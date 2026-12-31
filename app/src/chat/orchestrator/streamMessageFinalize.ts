/**
 * S7 终态提交 —— 流式收尾片段（U-18/S7，2026-10-18）
 *
 * 依据：`.trae/specs/stream-message-flow-split.md` §3-**S7** / §5（逐阶段拆分，每阶段一 PR）。
 *
 * ## 为什么外移
 * `runStreamMessage` 的 `finally` 是**终态提交的唯一收尾点**（S2 所有权释放 + S7 终态写入），
 * 顺序敏感且注释密度高。原实现内嵌在编排函数尾部，既推高函数行数，也让"顺序为何不可调换"
 * 的口径难以复用。本模块**逐字搬迁**该片段，语义与顺序**零变更**：
 *
 * 1. **资源释放**（最先）：`releaseStreamOwnership`（唯一释放点）+ 结束 interaction span；
 * 2. **兜底检查点**：`savePlainTextCheckpoint(trigger='fallback')`；
 * 3. **结束 stream span**（失败仅忽略 —— span 可能已结束）；
 * 4. **中止补齐**（最后）：`turn/start` 已写但 `turn/end` 未写 ⇒ 补 `canceled`
 *    （与 `EventLogRepair` 同口径；append 失败只 warn，不阻断，CS03）。
 *
 * ## 边界
 * - **不改变控制流**：本函数不 `return`、不 `throw`（除 `emitEvent` 内部已自带 fail-safe）；
 * - **只读传入状态**：`turnTrace` / `mutexHeld` / `governorAdmitted` 仅读，不回写；
 * - 顺序即契约：第 1 步不可因第 4 步 append 失败而跳过（见原实现注释）。
 */

import {
  getLogger,
  getOTelTracing,
  observeSessionFinalizeDurationMs,
  refreshSessionActiveSpansStaleMetric,
} from '@openliri/infra/monitoring';
import type { ChatSession } from '@modules/session/types/session.js';
import type { PlainTextCheckpoint } from '../services/PlainTextCheckpoint.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import type { PreparedStream } from './streamMessagePrepare.js';
import type { StreamAttemptOwnership } from './streamMessageAttempts.js';
import { endRequest } from '../services/requestBoundary.js';
import { REQUEST_END_OUTCOME } from '@modules/session/types/eventPayloads';
import { releaseStreamOwnership } from './streamMessageOwnership.js';
import { savePlainTextCheckpoint } from './plainTextCheckpointSave.js';
// 2026-11-24（批次 2）：兜底补写前查跨层单写者登记（与 ChatEventLogStore 共用）
import {
  hasTurnEnded,
  hasTurnSuspended,
  markTurnEnded,
} from '../turnEndRegistry';
// P2-S1（2026-12-11）：中止补齐也不裸写终态词，统一走收尾唯一判定点
import { TURN_STOP_REASONS, decideTurnEnd } from '../services/turnRuntime';
import type {
  EmitFailureTrace,
  StreamAppendResult,
  StreamEventPayload,
} from './streamMessageEvents.js';

const logger = getLogger('chat:streamFinalize');

/** 事件发射器（与 `makeEventEmitter` 的返回签名一致） */
type StreamEventEmitter = (
  event: StreamEventPayload,
  onFailure?: EmitFailureTrace
) => Promise<StreamAppendResult>;

/** `turn/start` ↔ `turn/end` 配对追踪（只读；写入发生在本片段之外） */
export interface StreamTurnTrace {
  started: boolean;
  turnNo: number;
  ended: boolean;
}

export interface FinalizeStreamFlowParams {
  host: ChatOrchestratorHost;
  session: ChatSession;
  mutex: PreparedStream['ctx']['mutex'];
  /** 跨 `try/finally` 共享的所有权对象（互斥锁 / 治理准入 / 尝试收口追踪，同一份） */
  ownership: StreamAttemptOwnership;
  turnTrace: StreamTurnTrace;
  emitEvent: StreamEventEmitter;
  streamSpan: PreparedStream['ctx']['streamSpan'];
  streamAbortController: PreparedStream['ctx']['streamAbortController'];
  plainTextCheckpoint: PlainTextCheckpoint;
  interactionTracing: PreparedStream['interactionTracing'];
}

/**
 * 执行流式收尾（原 `runStreamMessage` 的最外层 `finally` 片段）。
 *
 * 调用方必须放在 `finally` 中（正常返回与异常/中止路径都要走）；本函数自身**不抛错**。
 */
export async function finalizeStreamFlow(
  params: FinalizeStreamFlowParams
): Promise<void> {
  const {
    host,
    session,
    mutex,
    ownership,
    turnTrace,
    emitEvent,
    streamSpan,
    streamAbortController,
    plainTextCheckpoint,
    interactionTracing,
  } = params;
  const { mutexHeld, governorAdmitted } = ownership;
  const attemptTrace = ownership.attempt;
  const finalizeStartedAt = Date.now();

  // #2750：先完成 request/end + turn/end 兜底落盘，再在 finally 释放会话互斥锁/治理准入，
  // 避免下一轮在新一轮事件落盘前抢到锁导致旧 turn/end 排到新 turn/start 之后。
  try {
    // L3（2026-12-12）：悬空尝试补收口（`INV-EC-O6`）
    if (attemptTrace.open && !attemptTrace.settled) {
      await endRequest(
        (sid, event) => host.appendStreamEvent(sid, event),
        session.id,
        attemptTrace.requestId,
        {
          outcome: attemptTrace.threw
            ? REQUEST_END_OUTCOME.error
            : REQUEST_END_OUTCOME.aborted,
          turn: attemptTrace.turn,
        }
      );
      attemptTrace.settled = true;
      attemptTrace.open = false;
    }

    if (!turnTrace.started || turnTrace.ended) return;
    const turn =
      turnTrace.turnNo > 0 ? turnTrace.turnNo : host.toolRoundCount + 1;
    if (hasTurnEnded(session.id, turn) || hasTurnSuspended(session.id, turn))
      return;
    try {
      const appended = await emitEvent({
        type: 'turn/end',
        seq: 0,
        time: Date.now(),
        sessionId: session.id,
        data: {
          turn,
          finishReason: decideTurnEnd({
            stopReason: TURN_STOP_REASONS.aborted,
          }),
        },
      });
      if (appended.ok) markTurnEnded(session.id, turn);
      logger.warn(
        'streamMessageFlow: turn 中止未闭合 ⇒ 补写 turn/end(canceled)',
        {
          sessionId: session.id,
          turn: turnTrace.turnNo,
          aborted: streamAbortController.signal.aborted,
        }
      );
    } catch (err) {
      logger.warn('streamMessageFlow: 补写 turn/end(canceled) 失败', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    // P2 修复（AB-2）+ BUG-1/2 收敛 + P2-1e：**唯一释放点**，释放恰好一次。
    releaseStreamOwnership(mutex, session.id, mutexHeld, governorAdmitted);
    // #2745：controller 与 mutex 同源派生 —— 先释放锁，再按同一实例清理注册，
    // 收尾事件落盘期间 isSessionStreaming 仍为 true（与锁一致）；失败/早退路径也必经此处。
    if (
      host.sessionAbortControllers?.get(session.id) === streamAbortController
    ) {
      host.sessionAbortControllers.delete(session.id);
    }
    interactionTracing.endInteractionSpan();
    savePlainTextCheckpoint({
      checkpoint: plainTextCheckpoint,
      session,
      trigger: 'fallback',
    });
    try {
      getOTelTracing().endSpan(streamSpan);
    } catch {
      /* span 可能已结束 */
    }
    try {
      observeSessionFinalizeDurationMs(Date.now() - finalizeStartedAt);
      refreshSessionActiveSpansStaleMetric();
    } catch {
      // @ignore-catch — 观测失败不阻断收尾资源释放
    }
  }
}
