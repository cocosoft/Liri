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
 * 提交一次已 `applied` 的压缩。
 *
 * @param beforeMessages 压缩前消息（须含 `lastEventSeq`，否则无法派生折叠区间 ⇒ 拒绝提交）
 * @param afterMessages 压缩后消息
 * @param summaryEnvelope 可选：摘要调用信封（Tier3 有，Tier2 无）
 */
export async function commitCompactionToSession(params: {
  host: CompactionCommitHost;
  session: ChatSession;
  beforeMessages: readonly unknown[];
  afterMessages: readonly unknown[];
  summaryEnvelope?: unknown;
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
            summary,
            summaryMessageId,
            beforeTokens,
            afterTokens,
            summaryEnvelope: params.summaryEnvelope as never,
          }),
        });
        if (!appendResult.ok) {
          throw new Error(
            `appendStreamEvent failed: ${appendResult.reason ?? 'unknown'}`
          );
        }
        const summaryKeywords = extractSummaryKeywords(summary);
        let summaryTailSeq: number | undefined;
        try {
          const appendRes = await host.appendStreamEvent(session.id, {
            type: 'session/summary',
            schemaVersion: 1,
            seq: 0,
            time: Date.now(),
            sessionId: session.id,
            data: {
              content: summary,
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
            summary,
            summaryKeywords
          );
          if (summaryTailSeq !== undefined) {
            await host.rollupSessionSummaryToLongTerm?.({
              sessionId: session.id,
              content: summary,
              keywords: summaryKeywords,
              compactedRange,
              sourceEventSeqs: compressedSeqs,
              summarySeq: summaryTailSeq,
            });
          }
        } catch {
          // @ignore-catch — 记忆上卷失败不阻断主流程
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
          summaryLen: summary.length,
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

  return { committed, beforeTokens, afterTokens };
}
