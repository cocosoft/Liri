/**
 * compactionCommit — 压缩结果的**提交单一实现**（事件溯源 + 投影持久化）。
 *
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：此前只有"发送前预压缩"会写
 * `context/compaction` 事件并写回投影；**回合结束后的后台压缩**（含 Tier3 LLM 摘要）
 * 只改内存 `session.messages` ⇒ 重启后回到压缩前，模型可见摘要也无法从事件重建。
 *
 * 本模块把预压缩与后台压缩的提交收敛到一处：
 *   ① 同一估值器算前后 tokens；
 *   ② `context/compaction` + `session/summary` 事件（事件写成功才允许提交投影）；
 *   ③ 压缩区间表 + 记忆上卷；
 *   ④ 投影写盘（`replaceSessionMessages`，跨重启保持）。
 */
import { estimateMessagesTokens } from '@modules/ai';
import { mergeCompactionRanges } from '@modules/session';
import { configManager } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type { ChatSession } from '@modules/session/types/session';
import {
  buildCompactionDoneData,
  commitProjectionCompaction,
  deriveCompactionFold,
  extractSummaryKeywords,
  summaryMessageIdField,
} from './streamMessageHelpers.js';
import {
  extractStructuredFacts,
  hasStructuredFacts,
  renderStructuredFactsBlock,
} from '@modules/context';
import type { ChatMessage } from '@modules/ai';
import {
  buildContinuationSummary,
  validateCompactionCommit,
  type ContinuationSummary,
} from '@modules/compaction';

const logger = getLogger('chat:compactionCommit');

/** 提交所需的最小宿主端口（`ChatOrchestratorHost` 结构兼容） */
export interface CompactionCommitHost {
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  replaceSessionMessages?(
    sessionId: string,
    messages: readonly unknown[]
  ): Promise<void>;
  memoryManager?: {
    rollupSummary(
      sessionId: string,
      summary: string,
      keywords?: string[]
    ): void;
  } | null;
  rollupSessionSummaryToLongTerm?(input: {
    sessionId: string;
    content: string;
    keywords?: string[];
    compactedRange?: { startSeq: number; endSeq: number };
    sourceEventSeqs?: number[];
    summarySeq?: number;
  }): Promise<unknown>;
  /**
   * 2026-12-03：提交后立即持久化会话 metadata（`trajectoryCompactions` 等）。
   * 后台压缩在 finalize **之后**运行，若不在此落盘，区间缓存会滞后到下一次收尾。
   */
  persistSessionMetadata?(session: ChatSession): Promise<unknown>;
}

export interface CompactionCommitResult {
  committed: boolean;
  beforeTokens: number;
  afterTokens: number;
}

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：**确定性提取式摘要**（无 LLM）。
 *
 * 现场：Tier3 摘要 5 次全部 60s 超时，Tier2 折叠又没有摘要 ⇒ `memory.md` 永远为空，
 * 长会话重启后无法从摘要恢复任何语义。这里复用 `structuredFacts` 的确定性抽取
 * （路径 / shell 命令，均为机器可判定事实，不做"结论猜测"），产出可检索的摘要。
 *
 * 无任何结构化事实 ⇒ 返回空串（调用方保持"不写 summary 事件"，不造假摘要）。
 */
function clipExtractedText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}

function extractExtractableMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const record = message as {
    content?: unknown;
    blocks?: unknown;
  };
  const direct = extractMessageText(record.content);
  if (direct) return direct;
  if (!Array.isArray(record.blocks)) return '';
  const parts: string[] = [];
  for (const block of record.blocks) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    const blockRecord = block as {
      type?: unknown;
      text?: unknown;
      content?: unknown;
    };
    if (typeof blockRecord.type === 'string' && blockRecord.type !== 'text') {
      continue;
    }
    if (typeof blockRecord.text === 'string') {
      parts.push(blockRecord.text);
    } else if (typeof blockRecord.content === 'string') {
      parts.push(blockRecord.content);
    }
  }
  return parts.join('\n').trim();
}

/**
 * 2026-12-26（对标 DSH compaction-basic checkpoint 摘要）：无 LLM 摘要时，
 * 确定性抽取必须保留「当前任务目标（最近用户消息）+ 近期对话进展（最近助手正文）
 * + 结构化事实（路径/命令）」，不能只留路径/命令导致压缩失忆。
 */
export function buildExtractiveSummary(params: {
  messages: readonly unknown[];
  compactedRange: { startSeq: number; endSeq: number };
}): string {
  const facts = extractStructuredFacts(params.messages as ChatMessage[]);
  const userTexts: string[] = [];
  const assistantTexts: string[] = [];
  for (const message of params.messages) {
    const role = (message as { role?: unknown } | null)?.role;
    const text = extractExtractableMessageText(message);
    if (!text) continue;
    if (role === 'user') userTexts.push(text);
    else if (role === 'assistant') assistantTexts.push(text);
  }
  // #2793：长会话中最后一条用户消息常是「请继续」等短追问；
  // 取信息量最大的用户消息作为任务目标，避免真实目标在压缩后丢失。
  const goal = userTexts.reduce(
    (best, text) => (text.length > best.length ? text : best),
    ''
  );
  const progress = assistantTexts.slice(-3);
  const hasFacts = hasStructuredFacts(facts);
  if (!goal && progress.length === 0 && !hasFacts) return '';
  const { startSeq, endSeq } = params.compactedRange;
  const parts = [
    `【压缩摘要（确定性提取，未调用 LLM）】折叠区间 seq ${startSeq}–${endSeq}，` +
      `共 ${params.messages.length} 条消息。`,
  ];
  if (goal) {
    parts.push(`【当前任务目标】\n${clipExtractedText(goal, 600)}`);
  }
  if (progress.length > 0) {
    parts.push(
      `【近期对话进展】\n${progress
        .map((text) => `- ${clipExtractedText(text, 400)}`)
        .join('\n')}`
    );
  }
  if (hasFacts) parts.push(renderStructuredFactsBlock(facts));
  return parts.join('\n');
}

/**
 * 提交一次已 `applied` 的压缩。
 *
 * @param beforeMessages 压缩前消息（须含 `lastEventSeq`，否则无法派生折叠区间 ⇒ 拒绝提交）
 * @param afterMessages 压缩后消息
 * @param summaryEnvelope 可选：摘要调用信封（Tier3 有，Tier2 无）
 */
/** 从字符串或结构化文本块中提取纯文本（用户消息支持多模态/块数组形态） */
function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (
        block &&
        typeof block === 'object' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return (block as { text: string }).text;
      }
      return '';
    })
    .join('')
    .trim();
}

/**
 * 从待压缩消息派生最小任务续接状态：取最近一条非空用户消息作为当前目标。
 * 无用户目标时返回 undefined，由校验拒绝（不得丢失任务上下文）。
 */
function deriveTaskStateFromMessages(
  messages: readonly unknown[]
): ContinuationSummary | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as
      | { role?: unknown; content?: unknown }
      | null
      | undefined;
    if (message?.role === 'user') {
      const text = extractMessageText(message.content);
      if (text.length > 0) {
        return buildContinuationSummary({ goal: text.slice(0, 500) });
      }
    }
  }
  return undefined;
}

export async function commitCompactionToSession(params: {
  host: CompactionCommitHost;
  session: ChatSession;
  beforeMessages: readonly unknown[];
  afterMessages: readonly unknown[];
  summaryEnvelope?: unknown;
  /** 任务投影已就绪时传入；当前压缩上游尚未统一产出，先保留接线口 */
  taskState?: ContinuationSummary;
  /** P0-2（#1817）：压缩触发来源（仅模型主动请求时传 `'model'`；写进 context/compaction 事件） */
  requestedBy?: 'model';
}): Promise<CompactionCommitResult> {
  const { host, session } = params;
  const beforeTokens = estimateMessagesTokens(params.beforeMessages as never);
  const afterTokens = estimateMessagesTokens(params.afterMessages as never);
  const eventSourceCompact =
    configManager.env('EVENT_SOURCE_COMPACT') !== 'false';
  let eventWritten = false;
  let committed = false;

  try {
    if (eventSourceCompact) {
      const fold = deriveCompactionFold(
        params.beforeMessages,
        params.afterMessages as ReadonlyArray<{
          content?: string;
          lastEventSeq?: number;
          id?: string;
        }>
      );
      if (fold) {
        const { compressedSeqs, compactedRange, summary, summaryMessageId } =
          fold;
        // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：Tier2 折叠没有摘要（summary=''），
        // 旧实现仍写 5 条空 `session/summary` 事件并上卷空字符串 ⇒ 长期记忆永远为空。
        // 现分三种情况：① LLM 摘要 ⇒ 原样写；② 无 LLM 摘要但折叠区有结构化事实
        // （路径/命令）⇒ 写**确定性提取式摘要**（summaryKind=extractive）；③ 两者皆无 ⇒ 不写。
        // B20/P1-A（2026-12-15）：提取式计算提前到 done 事件之前 ⇒ done.summary 不再恒为空串
        // （有事实时写提取式摘要；确实为空时标 summaryEmpty:true，供消费方区分）。
        const llmSummary = summary.trim();
        const removedSeqs = new Set(compressedSeqs);
        const extractiveSummary = llmSummary
          ? ''
          : buildExtractiveSummary({
              messages: params.beforeMessages.filter((m) => {
                const seq = (m as { lastEventSeq?: number }).lastEventSeq;
                return typeof seq === 'number' && removedSeqs.has(seq);
              }),
              compactedRange,
            });
        const effectiveSummary = llmSummary || extractiveSummary;
        // P2-4 接入：写事件/投影前校验提交不变量（单调下降/摘要健康/可选任务续接）
        const taskState =
          params.taskState ??
          deriveTaskStateFromMessages(params.beforeMessages);
        const commitInvariant = validateCompactionCommit(
          {
            beforeTokens,
            afterTokens,
            beforeBasis: 'messages_estimator',
            afterBasis: 'messages_estimator',
            summary: effectiveSummary,
            summaryEmpty: effectiveSummary === '',
            taskState,
          },
          {
            // Tier2 无摘要折叠是既有合法路径；Tier3（带摘要信封）仍拒绝空摘要
            allowEmptySummary: !params.summaryEnvelope,
            requireTaskState: true,
          }
        );
        if (!commitInvariant.ok) {
          logger.warn('compaction:提交不变量校验失败，拒绝写入事件/投影', {
            sessionId: session.id,
            reason: commitInvariant.reason,
            beforeTokens,
            afterTokens,
            summaryLen: effectiveSummary.length,
            compressedCount: compressedSeqs.length,
          });
          return { committed: false, beforeTokens, afterTokens };
        }
        const appendResult = await host.appendStreamEvent(session.id, {
          type: 'context/compaction',
          schemaVersion: 1,
          seq: 0,
          time: Date.now(),
          sessionId: session.id,
          // D6：replace 语义溯源（被折叠的源消息事件 seq）
          sourceEventSeqs: compressedSeqs,
          data: buildCompactionDoneData({
            compactedRange,
            summary: effectiveSummary,
            summaryEmpty: effectiveSummary === '',
            summaryMessageId,
            beforeTokens,
            afterTokens,
            summaryEnvelope: params.summaryEnvelope as never,
            ...(params.requestedBy !== undefined
              ? { requestedBy: params.requestedBy }
              : {}),
          }),
        });
        if (!appendResult.ok) {
          throw new Error(
            `appendStreamEvent failed: ${appendResult.reason ?? 'unknown'}`
          );
        }
        const summaryKeywords = extractSummaryKeywords(effectiveSummary);
        if (effectiveSummary) {
          let summaryTailSeq: number | undefined;
          try {
            const appendRes = await host.appendStreamEvent(session.id, {
              type: 'session/summary',
              schemaVersion: 1,
              seq: 0,
              time: Date.now(),
              sessionId: session.id,
              data: {
                content: effectiveSummary,
                ...(llmSummary ? {} : { summaryKind: 'extractive' as const }),
                keywords: summaryKeywords,
                ...summaryMessageIdField(summaryMessageId),
                compactedRange,
                sourceEventSeqs: compressedSeqs,
              },
            });
            if (appendRes.ok) summaryTailSeq = appendRes.tailSeq;
          } catch (summaryErr) {
            logger.warn('compaction:session/summary 事件写入失败', {
              sessionId: session.id,
              error:
                summaryErr instanceof Error
                  ? summaryErr.message
                  : String(summaryErr),
            });
          }
          try {
            host.memoryManager?.rollupSummary(
              session.id,
              effectiveSummary,
              summaryKeywords
            );
            if (summaryTailSeq !== undefined) {
              await host.rollupSessionSummaryToLongTerm?.({
                sessionId: session.id,
                content: effectiveSummary,
                keywords: summaryKeywords,
                compactedRange,
                sourceEventSeqs: compressedSeqs,
                summarySeq: summaryTailSeq,
              });
            }
          } catch {
            // @ignore-catch — 记忆上卷失败不阻断主流程
          }
        } else {
          logger.info('compaction:skip_empty_summary_event', {
            sessionId: session.id,
            compactedRange,
            reason: 'tier2_or_empty_summary',
          });
        }
        const existing = session.metadata?.trajectoryCompactions as
          | Array<{
              startSeq: number;
              endSeq: number;
              summaryMessageId?: string;
            }>
          | undefined;
        session.metadata = {
          ...session.metadata,
          trajectoryCompactions: mergeCompactionRanges([
            ...(existing ?? []),
            { ...compactedRange, summaryMessageId },
          ]),
        };
        // metadata 立即落盘（后台压缩在 finalize 之后运行，否则区间缓存滞后到下一次收尾）
        try {
          await host.persistSessionMetadata?.(session);
        } catch (metaErr) {
          logger.warn('compaction:metadata 落盘失败（非致命，事件仍为准）', {
            sessionId: session.id,
            error: metaErr instanceof Error ? metaErr.message : String(metaErr),
          });
        }
        logger.info('compaction:已写 context/compaction 事件', {
          sessionId: session.id,
          compactedRange,
          summaryLen: effectiveSummary.length,
          summaryKind: llmSummary
            ? 'llm'
            : effectiveSummary
              ? 'extractive'
              : 'none',
          summaryMessageId,
          compressedCount: compressedSeqs.length,
        });
        eventWritten = true;
      }
    }
    committed = await commitProjectionCompaction(logger, session, {
      after: params.afterMessages,
      eventSourceCompact,
      eventWritten,
      persistSessionMessages: host.replaceSessionMessages,
    });
  } catch (err) {
    logger.warn('compaction:写 context/compaction 事件失败，不提交投影压缩', {
      sessionId: session.id,
      error: err instanceof Error ? err.message : String(err),
    });
    committed = false;
  }

  // issue #2051：模型主动/后台压缩提交成功后统一广播 session:compacted
  if (committed) {
    try {
      const { broadcastEvent } =
        await import('@modules/infrastructure/http/handlers/handler-utils');
      broadcastEvent('session:compacted', { id: session.id });
    } catch {
      // @ignore-catch — 广播失败不影响压缩提交结果
    }
  }

  return { committed, beforeTokens, afterTokens };
}
