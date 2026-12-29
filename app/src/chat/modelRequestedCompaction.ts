/**
 * modelRequestedCompaction —— P0-2（#1817）模型主动请求的受控压缩（单一实现，ReAct / TAOR 共用）
 *
 * 消费 `context_compact` 工具登记的请求（`takeModelCompactionRequest`）：
 * - 复用 `compactionOrchestrator.compactSessionInBackground`（强制 trigger + 模型摘要）；
 * - 复用 `commitCompactionToSession`（事件 `context/compaction{requestedBy:'model'}` +
 *   投影/metadata 持久化）；
 * - 未生效（未缩减 / 压缩锁占用 / 反抖动冷却）⇒ 写 failed 事件如实留痕，不阻断循环；
 * - 开关关闭 / 无提交宿主 / 无请求 ⇒ 不消费、不执行（零行为变更）。
 *
 * 调用方：ReAct 的 `runBeforeReasoning`（`agentPreReasoning.ts`）与 TAOR 的
 * `maybeCompactModelRequested` 钩子（`taorContextWiring.ts` 装配，经 `beforeReasoning` 调用）。
 */
import type { ChatMessage } from '@modules/ai';
import { isModelCompactionEnabled } from '@openliri/infra/config/modelCompactionSetting';
import { resolveContextWindow } from '@openliri/infra/utils/ContextWindowResolver';
import { compactionOrchestrator } from '@modules/context';
import { takeModelCompactionRequest } from '@modules/compaction';
import { getLogger } from '@openliri/infra/monitoring';
import type { ChatSession } from '@modules/session/types/session.js';
import type { LiriEvent } from '@modules/session/types/events.js';
import { COMPACTION_EVENT_PHASE_FAILED } from '@modules/session/types/eventPayloads';
import {
  commitCompactionToSession,
  type CompactionCommitHost,
} from './orchestrator/compactionCommit.js';

const logger = getLogger('chat:modelRequestedCompaction');

/** 事件写入面（宿主 `appendStreamEvent` 的窄形状） */
export type ModelCompactionAppendEvent = (
  sessionId: string,
  event: LiriEvent
) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;

export interface ModelRequestedCompactionDeps {
  sessionId: string;
  session?: ChatSession;
  /**
   * 显式模型名（优先于 `session.metadata.model`）。
   * `undefined` ⇒ 回落 session 元数据；空串视为显式值（与 ReAct 原口径一致）。
   */
  model?: string;
  estimateMessagesTokens: (messages: Record<string, unknown>[]) => number;
  compactionCommitHost?: CompactionCommitHost;
  appendStreamEvent?: ModelCompactionAppendEvent;
  flushPendingPersists?: () => Promise<void>;
}

/** 仅接受有限非负数（`undefined`/NaN/Infinity/负数 ⇒ 视为缺失，不造值） */
function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * 执行一次模型主动请求的受控压缩（若确有登记且开关开启）。
 *
 * @returns `true` = 已提交并改写 `session.messages`；`false` = 未请求 / 未生效 / 被门控跳过。
 * @remarks 不直接改写调用方的循环消息数组；调用方在返回 `true` 后从 `session.messages` 同步。
 */
export async function runModelRequestedCompaction(
  deps: ModelRequestedCompactionDeps
): Promise<boolean> {
  if (!isModelCompactionEnabled()) return false;
  const commitHost = deps.compactionCommitHost;
  const session = deps.session;
  if (!commitHost || !session) return false;
  const request = takeModelCompactionRequest(deps.sessionId);
  if (!request) return false;
  try {
    if (deps.flushPendingPersists) {
      await deps.flushPendingPersists();
    }
  } catch {
    // @ignore-catch — flush 失败仍尝试用当前 session.messages（CS03）
  }
  const model =
    deps.model !== undefined
      ? deps.model
      : typeof session.metadata?.model === 'string'
        ? session.metadata.model
        : '';
  const sessionMessages = (session.messages ?? []) as unknown as ChatMessage[];
  if (sessionMessages.length === 0) return false;
  const rawInputTokens =
    finiteNonNegative(
      deps.estimateMessagesTokens(
        session.messages as unknown as Record<string, unknown>[]
      )
    ) ?? 0;
  const windowTokens =
    finiteNonNegative(resolveContextWindow(model).tokens) ?? 0;

  let applied = false;
  try {
    applied = await compactionOrchestrator.compactSessionInBackground(
      () => session.messages as unknown as ChatMessage[],
      (messages) => {
        session.messages = messages as unknown as ChatSession['messages'];
      },
      {
        model,
        sessionId: session.id,
        ...(request.focus ? { focus: request.focus } : {}),
      },
      {
        preEvaluated: {
          decision: 'trigger',
          rawInputTokens,
          uncalibratedTotal: rawInputTokens,
          calibratedTotal: rawInputTokens,
          estimateLowerBound: false,
          maxTokens: windowTokens,
          ratio: windowTokens > 0 ? rawInputTokens / windowTokens : 0,
          reason: 'model_requested',
        },
        ...(request.summary !== undefined
          ? { modelSummary: request.summary }
          : {}),
        commit: async (before, after, envelope) => {
          const res = await commitCompactionToSession({
            host: commitHost,
            session,
            beforeMessages: before,
            afterMessages: after,
            summaryEnvelope: envelope,
            requestedBy: 'model',
          });
          return res.committed;
        },
      }
    );
  } catch (err) {
    logger.warn('chat:modelRequestedCompaction:exception', {
      sessionId: deps.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    applied = false;
  }

  if (applied) {
    logger.info('chat:modelRequestedCompaction:applied', {
      sessionId: deps.sessionId,
      model,
      messageCount: (session.messages ?? []).length,
    });
    return true;
  }

  // 未生效（未缩减 / 压缩锁占用 / 反抖动冷却）：写 failed 事件如实留痕，不阻断循环
  try {
    await deps.appendStreamEvent?.(deps.sessionId, {
      type: 'context/compaction',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: deps.sessionId,
      data: {
        phase: COMPACTION_EVENT_PHASE_FAILED,
        requestedBy: 'model',
        reason: 'no_effect',
        message:
          '模型请求的上下文压缩未生效（摘要未缩减上下文 / 压缩锁占用 / 反抖动冷却）',
        beforeTokens: rawInputTokens,
      },
    });
  } catch {
    // @ignore-catch — 失败事件落盘失败不阻断工具循环（CS03）
  }
  return false;
}
