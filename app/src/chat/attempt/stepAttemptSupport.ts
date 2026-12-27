/**
 * stepAttempt 类型与状态/收口辅助（P2 切片 24 / issue #1712 自 stepAttempt.ts 抽出）
 */
import { type MaxOutputRetryState } from '@modules/ai';
import { createStreamLoopStats } from '../orchestrator/preSendContextProtection.js';
import { buildRequestTimingPayload } from '../orchestrator/streamMessageHelpers.js';
import { type RetryNotice } from '../orchestrator/streamMessageRetryDecision.js';
import { endRequest } from '../services/requestBoundary.js';
import { type RequestEndOutcome } from '@modules/session/types/eventPayloads';
import type { AttemptPolicy } from './attemptPolicy.js';
import type { ChatOrchestratorHost } from '../orchestrator/ChatOrchestratorHost.js';
import type { makeEventEmitter } from '../orchestrator/streamMessageEvents.js';
import type {
  ChatResponse,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ToolAwareClient, ToolDefinition } from '@modules/ai';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('chat:streamFlow');

type PreparedStreamCtx = Awaited<
  ReturnType<ChatOrchestratorHost['_prepareStreamSession']>
>;

/** 互斥锁 / 资源治理准入：跨 `try/finally` 共享（中止时返回值不交付，故原地写入） */
export interface StreamAttemptOwnership {
  mutexHeld: boolean;
  governorAdmitted: boolean;
  /** L3（2026-12-12）：尝试收口追踪（同一对象，收尾据此补写 `request/end`） */
  attempt: StreamAttemptTrace;
}

/**
 * 创建跨 `try/finally` 共享的所有权对象（**唯一构造点**）。
 *
 * 为什么把尝试收口追踪也放进来：`streamMessageFlow` 的函数行数受棘轮约束
 * （`function-size-baseline.json`：只允许缩小）⇒ 复用既有对象，不新增顶层 `const`。
 */
export function createStreamOwnership(): StreamAttemptOwnership {
  return {
    mutexHeld: false,
    governorAdmitted: false,
    attempt: { open: false, settled: false, threw: false },
  };
}

/** `turn/start` ↔ `turn/end` 配对追踪（中止补齐用；与调用方共享同一对象） */
export interface StreamTurnTrace {
  started: boolean;
  turnNo: number;
  ended: boolean;
}

/**
 * 尝试收口追踪（L3「尝试收口契约」，2026-12-12；`INV-EC-O6`）
 *
 * **为什么与调用方共享同一对象**：客户端中止时消费方 `.return()` 关闭本生成器 ⇒
 * 返回值不交付、`request/end` 也不会被本函数写到 ⇒ 事件流会留下"有 `request/start`
 * 无 `request/end`"的悬空尝试。共享对象让 `finalizeStreamFlow` 在收尾时补写一条
 * （归因 `aborted` / `error`，由 `threw` 区分）。
 */
export interface StreamAttemptTrace {
  /** 当前有已发出、尚未收口的请求 */
  open: boolean;
  /** 当前尝试已由本函数收口（正常出口写过 `request/end`） */
  settled: boolean;
  /** 调用方是否观察到异常穿透（决定补写归因为 `error` 还是 `aborted`） */
  threw: boolean;
  /** 当前尝试的 requestId（能拿才写） */
  requestId?: number;
  /** 当前尝试归属的 turn（能拿才写） */
  turn?: number;
}

/** 一次 step 尝试（含其重试）的入参：turn 边界准备 + 共享所有权 */
export interface StepAttemptInput {
  host: ChatOrchestratorHost;
  session: ChatSession;
  options?: StreamMessageOptions;
  turnModel?: string;
  assistantMessageId: string;
  streamSpan: PreparedStreamCtx['streamSpan'];
  streamAbortController: AbortController;
  mutex: PreparedStreamCtx['mutex'];
  activeClient: ToolAwareClient;
  toolDefinitions: ToolDefinition[];
  /** 本轮 API 消息（循环内可能被截断/追加续写消息而替换） */
  apiMessages: Array<Record<string, unknown>>;
  emitEvent: ReturnType<typeof makeEventEmitter>;
  turnTrace: StreamTurnTrace;
  ownership: StreamAttemptOwnership;
  /** P1 策略契约（由 turn 边界按 preset 解析后传入；本文件只读） */
  policy: AttemptPolicy;
}

/** step 尝试的终态交付（turn 边界据此做结果整形，不重新判定任何分支） */
export interface StepAttemptOutcome {
  finalResponse: ChatResponse | null;
  accumulatedContent: string;
  /** 循环内可能被替换（截断续写 / 降级指令注入 / 上下文截断）后的最终消息 */
  apiMessages: Array<Record<string, unknown>>;
  retryState: MaxOutputRetryState;
  streamErrorDetail?: string;
  currentTurnNo: number;
  currentRequestId?: number;
  streamStats: ReturnType<typeof createStreamLoopStats>;
}

/**
 * 重试/终态提示落盘（P0 落盘缺口 2026-08-25：重试类提示写 `assistant/status`，
 * 刷新后回放可见）。P2-1c：单一 append 入口（失败不阻断主流程 · CS03）——
 * `yield` 侧仍留在各分支（生成器内不能经函数转发 `yield`）。
 */
export async function persistStreamStatusNotice(
  emitEvent: StepAttemptInput['emitEvent'],
  sessionId: string,
  notice: RetryNotice
): Promise<void> {
  await emitEvent({
    // P3-7a: seq 由 append 原子分配（seq: 0）
    type: 'assistant/status',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: sessionId,
    data: notice.eventData,
  });
}

export function buildRequestEndPayload(
  outcome: RequestEndOutcome,
  turn: number | undefined,
  stopReason: string | undefined,
  attemptStartedAt: number
) {
  return {
    outcome,
    turn,
    stopReason,
    durationMs:
      attemptStartedAt > 0
        ? Math.max(0, Date.now() - attemptStartedAt)
        : undefined,
  };
}

export function warnRequestEndAppendFailure(
  appended: Awaited<ReturnType<typeof endRequest>>,
  sessionId: string,
  outcome: RequestEndOutcome
): void {
  if (!appended || !appended.ok) {
    logger.warn('request/end 事件追加失败（尝试结局归因）', {
      sessionId,
      outcome,
      reason: appended?.reason ?? 'append-threw',
    });
  }
}

export async function recordAttemptTiming(params: {
  host: ChatOrchestratorHost;
  sessionId: string;
  firstChunkElapsedMs: number | null;
  firstContentChunkAt: number | null;
  requestStartAt: number;
  requestId: number | undefined;
}): Promise<void> {
  if (params.firstChunkElapsedMs === null) return;
  const requestTiming = buildRequestTimingPayload({
    ttfbMs: params.firstChunkElapsedMs,
    ttftAt: params.firstContentChunkAt,
    requestStartAt: params.requestStartAt,
    requestId: params.requestId,
  });
  const timingAppend = await params.host.appendStreamEvent(params.sessionId, {
    type: 'metric/timing',
    seq: 0,
    time: Date.now(),
    sessionId: params.sessionId,
    data: requestTiming,
  });
  if (!timingAppend.ok) {
    logger.warn('metric/timing 事件追加失败（请求延迟）', {
      sessionId: params.sessionId,
      reason: timingAppend.reason,
    });
  }
}
