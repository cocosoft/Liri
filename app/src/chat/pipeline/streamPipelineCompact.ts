/**
 * StreamPipeline 上下文压缩实现（P2 切片 17 / issue #1570 自 StreamPipeline.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import {
  messageText,
  type ContextTruncationRecord,
  type PipelineContext,
} from './streamPipelineTypes';

const logger = getLogger('chat:pipeline');

export interface StreamCompactHost {
  ctx: PipelineContext;
  getEffectiveModel(): Promise<string>;
}
import { join } from 'path';
import { handleError } from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import { estimateMessagesTokens } from '@modules/ai';
import {
  resolveMaxContextTokens,
  resolveEffectiveTurnModel,
} from '../services/ChatHelper';
import {
  compactionOrchestrator,
  DEFAULT_RETENTION_WARN_RATIO,
  measureRetention,
  type CompactionOutcome,
} from '@modules/context';
import type { ChatMessage } from '@modules/ai';

/** 上下文压缩（S4/B3：发生有损丢弃时额外透出 `truncated` 供调用方落事件） */
export async function compactContextImpl(host: StreamCompactHost): Promise<{
  applied: boolean;
  beforeTokens: number;
  afterTokens: number;
  savedPercent: number;
  truncated?: ContextTruncationRecord;
}> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('chat:pipeline:compactContext', {
    'session.id': host.ctx.session.id,
  });
  // 注：`options` 在本方法尾部仍用于进度回调（`options?.onProgress`），不可删
  const { session, options } = host.ctx;
  // 2026-09-27（服务端自发轮次的模型归属）：本轮**实际会用的模型** —— 自发轮次不带
  // `options.model`，若此处只读它，`resolveMaxContextTokens('')` 会回落硬编码 128k，
  // 导致按错误窗口压缩/截断（过压或欠保护）。此处解析一次，本方法内**全程复用**
  // （日志 / compact 决策 / 三处窗口判定），零额外模型调用（见 `resolveEffectiveTurnModel`）。
  const model = await host.getEffectiveModel();
  const beforeCompact = estimateMessagesTokens(host.ctx.apiMessages);
  // 耗时日志：发送路径压缩入口（skipTier3Sync 模式应毫秒级返回，不含 Tier3）
  const ctxStart = Date.now();
  logger.info('compaction:ctx_start — 发送路径压缩开始', {
    sessionId: session.id,
    model,
    messageCount: host.ctx.apiMessages.length,
    estimatedTokens: beforeCompact,
    skipTier3Sync: true,
    // INV-EC-B4（2026-12-01）：本路径按**模型窗口**判定（`resolveMaxContextTokens`），
    // 不是 45K 分层工作集窗口；两者不得混算节省率。
    windowBasis: 'model',
  });

  // 压缩结果（try 内赋值，供完成日志引用）；B3-3：含可选 `failure` 归因
  let compResult: CompactionOutcome | undefined;
  // S4/B3：本次调用是否发生**有损截断**（四条路径至多命中一条）
  let truncated: ContextTruncationRecord | null = null;

  try {
    compResult = await compactionOrchestrator.compact(
      host.ctx.apiMessages as unknown as ChatMessage[],
      { model, sessionId: session.id },
      // 异步压缩（2026-08-14 补充落地）：发送路径不阻塞等待 Tier3（LLM 摘要），
      // 仅同步 Tier1/2；Tier3 由发送后 compactSessionInBackground 后台执行写回
      { skipTier3Sync: true }
    );
    if (compResult.applied) {
      span?.addEvent('compaction.applied', {
        before: beforeCompact,
        after: estimateMessagesTokens(
          compResult.messages as unknown as ChatMessage[]
        ),
      });
      host.ctx.apiMessages = compResult.messages as unknown as Record<
        string,
        unknown
      >[];
      // C5 修复（压缩链路排查 2026-08-13）：压缩 applied 后仍校验是否 ≤ 窗口——
      // 与 sendMessageFlow 一致。Tier3 内部仅保证 afterTokens < beforeTokens，
      // 压缩后仍超限直接发送会 400 context 超限，追加截断兜底。
      const postAfter = estimateMessagesTokens(host.ctx.apiMessages);
      const postMaxCtx = resolveMaxContextTokens(model);
      if (postMaxCtx > 0 && postAfter > postMaxCtx) {
        logger.warn('compaction:post_check — 压缩后仍超窗口，追加截断', {
          sessionId: session.id,
          afterTokens: postAfter,
          maxCtx: postMaxCtx,
        });
        truncated =
          (await truncateApiMessages(
            host.ctx,
            postMaxCtx,
            session.id,
            'post_compaction_overflow'
          )) ?? truncated;
      }
    } else {
      // B3-3（2026-09-23）：压缩**失败**（编排器已结构化归因，`CompactionOutcome.failure`）
      // ⇒ 走本方法**既有**的失败通道（span 事件 `compaction.failed` + WARN，与下方 catch
      // 分支同口径），**不再误报为 skipped**。兜底行为不变：照旧转入截断策略。
      if (compResult.failure) {
        span?.addEvent('compaction.failed', {
          reason: compResult.failure.reason,
          error: compResult.failure.message,
          probePhase: compResult.failure.probePhase ?? '',
        });
        logger.warn('compaction:failed — 降级到截断策略（结构化归因）', {
          sessionId: session.id,
          reason: compResult.failure.reason,
          error: compResult.failure.message,
          probePhase: compResult.failure.probePhase,
          elapsedMs: compResult.failure.elapsedMs,
        });
      } else {
        span?.addEvent('compaction.skipped', {
          reason: 'orchestrator_not_applied',
        });
        logger.info('compaction:skipped — 未压缩，转入截断策略', {
          sessionId: session.id,
          beforeTokens: beforeCompact,
          afterTokens: estimateMessagesTokens(host.ctx.apiMessages),
          reason: 'orchestrator_not_applied',
        });
      }
      const maxCtx = resolveMaxContextTokens(model);
      const afterTokens = estimateMessagesTokens(host.ctx.apiMessages);
      // P1-4（2026-08-27）：context-overflow 强触发——常规评估未压缩但确认超窗口时，
      // 以 trigger 决策强制再跑一次 Tier1/2（毫秒级，仍 skipTier3Sync），
      // 截断仅作最后兜底，避免"确认溢出却只截断丢信息"（对标 dsh context-overflow trigger）。
      if (maxCtx > 0 && afterTokens > maxCtx) {
        const forced = await compactionOrchestrator.compact(
          host.ctx.apiMessages as unknown as ChatMessage[],
          { model, sessionId: session.id },
          {
            skipTier3Sync: true,
            preEvaluated: {
              decision: 'trigger' as const,
              // G2（2026-11-18）：本处 afterTokens 为原始估算，三值同源（未过 tracker）
              rawInputTokens: afterTokens,
              uncalibratedTotal: afterTokens,
              calibratedTotal: afterTokens,
              estimateLowerBound: false,
              maxTokens: maxCtx,
              ratio: maxCtx > 0 ? afterTokens / maxCtx : 0,
            },
          }
        );
        if (forced.applied) {
          host.ctx.apiMessages = forced.messages as unknown as Record<
            string,
            unknown
          >[];
          logger.warn(
            'compaction:context_overflow — 强制压缩生效（截断前压缩）',
            {
              sessionId: session.id,
              beforeTokens: afterTokens,
              afterTokens: estimateMessagesTokens(host.ctx.apiMessages),
              maxCtx,
            }
          );
        } else {
          logger.warn(
            'compaction:context_overflow — 强制压缩仍无效，执行截断兜底',
            {
              sessionId: session.id,
              tokens: afterTokens,
              maxCtx,
            }
          );
          truncated =
            (await truncateApiMessages(
              host.ctx,
              maxCtx,
              session.id,
              'forced_compaction_ineffective'
            )) ?? truncated;
        }
      } else {
        truncated =
          (await truncateApiMessages(
            host.ctx,
            maxCtx,
            session.id,
            'compaction_not_applied'
          )) ?? truncated;
      }
    }
  } catch (compErr) {
    span?.addEvent('compaction.failed', {
      error: compErr instanceof Error ? compErr.message : String(compErr),
    });
    logger.warn('compaction:failed — 降级到截断策略', {
      sessionId: session.id,
      error: compErr instanceof Error ? compErr.message : String(compErr),
    });
    const maxCtx = resolveMaxContextTokens(model);
    truncated =
      (await truncateApiMessages(
        host.ctx,
        maxCtx,
        session.id,
        'compaction_exception'
      )) ?? truncated;
    handleError(compErr, {
      module: 'chat:manager',
      action: 'compaction',
      context: { sessionId: session.id },
    }).catch(() => {});
  } finally {
    try {
      otel.endSpanSafe(span);
    } catch {
      /* @ignore-catch — span 可能已结束，结束失败可忽略 */
    }
  }

  const applied = compResult?.applied ?? false;
  const afterTokens = estimateMessagesTokens(host.ctx.apiMessages);
  const savedPercent =
    afterTokens > 0 ? Math.round((1 - afterTokens / beforeCompact) * 100) : 0;
  if (savedPercent > 0) {
    // B19 P1-A：与 ctx_done 同源字段（applied/savedPercent/truncated 同值），
    // 消除"completed 省 91% + ctx_done applied:false"的自相矛盾日志。
    logger.info('compaction:completed', {
      sessionId: session.id,
      before: beforeCompact,
      after: afterTokens,
      savedPercent,
      applied,
      truncated: truncated !== null,
    });
    options?.onProgress?.({
      stage: 'generating',
      message: `上下文已压缩: ${beforeCompact} → ${afterTokens} tokens（节省 ${savedPercent}%）`,
    });
    // 1.8 修复：压缩提示不再落盘为系统消息（context_state 仅作流式进度提示，
    // 落盘会污染会话内容与导出文件）；压缩记录由 logger + unifiedTracker 保留。
    host.ctx.unifiedTracker.recordCompaction(beforeCompact, afterTokens);
  }

  // 耗时日志：发送路径压缩完成——elapsedMs 应毫秒级（Tier1/2 同步）；
  // 若接近 60s 说明 skipTier3Sync 未生效（Tier3 仍同步阻塞），据此确认异步化效果
  const ctxElapsed = Date.now() - ctxStart;
  logger.info('compaction:ctx_done — 发送路径压缩完成', {
    sessionId: session.id,
    elapsedMs: ctxElapsed,
    applied,
    savedPercent,
    beforeTokens: beforeCompact,
    afterTokens: estimateMessagesTokens(host.ctx.apiMessages),
    skipTier3Sync: true,
    tier3SyncBlocked: ctxElapsed > 5000,
  });

  // 返回压缩信息（供 streamMessageFlow 发射前端可见的压缩状态块）
  return {
    applied,
    beforeTokens: beforeCompact,
    afterTokens: estimateMessagesTokens(host.ctx.apiMessages),
    savedPercent,
    // S4/B3：有损丢弃必须可被上层落事件（无丢弃 ⇒ 不带该键，保持既有载荷形状）
    ...(truncated ? { truncated } : {}),
  };
}

/**
 * 把 apiMessages 丢到 `maxTokens` 以内（保留 system + 最新消息）。
 *
 * S4/B3（2026-11-30）：返回**可对账记录**（丢了几条 / 前后 token / 归因），
 * 由 `compactContext()` 透出、调用方落 `context/compaction{phase:'truncated'}`；
 * 无丢弃 ⇒ `null`（不产生噪音事件）。
 */
export async function truncateApiMessages(
  ctx: PipelineContext,
  maxTokens: number,
  sessionId: string,
  reason: ContextTruncationRecord['reason']
): Promise<ContextTruncationRecord | null> {
  const beforeTokens = estimateMessagesTokens(ctx.apiMessages);
  let totalTokens = beforeTokens;
  // 2026-10-17（M5 收口）：记录被丢弃消息原文，用于**保留度探针**（此前只有 token 体积，
  // 无法回答"关键文件路径/工具名是否被截没了"）。
  const removedTexts: string[] = [];
  while (totalTokens > maxTokens && ctx.apiMessages.length > 2) {
    // BUG-C 修复：从 index 1 起跳过 role === 'system' 的消息，
    // 避免截断误删系统提示（角色设定/工具定义/压缩摘要）。
    // 仅当头部之后全是 system 时（findIndex 返回 -1）停止截断。
    const idx = ctx.apiMessages.findIndex(
      (m, i) => i > 0 && (m as Record<string, unknown>).role !== 'system'
    );
    if (idx === -1) break;
    const [removed] = ctx.apiMessages.splice(idx, 1);
    removedTexts.push(messageText(removed));
    logger.debug('截断消息', {
      sessionId,
      removedRole: (removed as Record<string, unknown>)?.role,
      remainingTokens: estimateMessagesTokens(ctx.apiMessages),
    });
    totalTokens = estimateMessagesTokens(ctx.apiMessages);
  }
  // S4/B3：没有真的丢消息 ⇒ 不产生截断记录（也不落事件，避免噪音）
  if (removedTexts.length === 0) return null;

  // 保留度探针：只告警、不改行为（阈值与折叠区口径同源）
  const retention = measureRetention(
    removedTexts.join('\n'),
    ctx.apiMessages.map(messageText).join('\n')
  );
  if (retention.total > 0 && retention.ratio < DEFAULT_RETENTION_WARN_RATIO) {
    logger.warn('truncate:low_retention', {
      sessionId,
      removedCount: removedTexts.length,
      ratio: Number(retention.ratio.toFixed(3)),
      total: retention.total,
      retained: retention.retained,
      missing: retention.missing,
    });
  }

  const record: ContextTruncationRecord = {
    droppedMessages: removedTexts.length,
    beforeTokens,
    afterTokens: estimateMessagesTokens(ctx.apiMessages),
    reason,
  };
  logger.warn('truncate:applied — 上下文已显式截断', {
    sessionId,
    ...record,
  });
  return record;
}
