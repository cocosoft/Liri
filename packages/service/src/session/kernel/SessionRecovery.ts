/**
 * 阶段 P2（2026-12-22）：只读恢复规划 + 写句柄应用 interruptedTurnClosers。
 *
 * 语义：
 * - 读侧只扫描事件，不改盘；
 * - 仅对“打开且未挂起”的 turn 追加非终态收尾 `turn/end { finishReason:'canceled', synthetic:true }`；
 * - 挂起轮（等待审批/操作）不补 closer；
 * - 应用后再扫描应为空（幂等，不重复追加 closer）。
 */
import type { LiriEvent } from '../types/events';
import type {
  SessionAppendResult,
  SessionEventInput,
  SessionHandle,
  SessionPersistencePort,
} from '../contracts/sessionPersistenceContract';
import { recordSyntheticInterrupt } from '@openliri/infra/monitoring';
import { replaySessionEvents } from '../state/sessionInvariant';
import { SessionFormatUnsupportedError } from '../contracts/sessionPersistenceContract';
import { broadcastSessionEvent } from './SessionEventBroadcast';
import {
  INTERRUPTED_TOOL_FAILURE_KIND,
  INTERRUPTED_TOOL_RESULT_TEXT,
  RECOVERY_TERMINATION_REASON,
  RECOVERY_TURN_FINISH_REASON,
  planRecoveryClosers,
  RecoveryEventTracker,
} from '../recovery/RecoveryCloserSemantics';
export {
  INTERRUPTED_TOOL_FAILURE_KIND,
  INTERRUPTED_TOOL_RESULT_TEXT,
  RECOVERY_TERMINATION_REASON,
  RECOVERY_TURN_FINISH_REASON,
} from '../recovery/RecoveryCloserSemantics';

export interface RecoveryPlanOptions {
  now?: number;
  terminationReason?: string;
  /** 覆盖中断工具调用的合成结果文案（测试/诊断用） */
  toolResultText?: string;
}

/**
 * 中断工具调用的合成终态文案（对齐 DSH interruptedTurnClosers 语义）：
 * 结果未知时不得指导模型盲目重试有副作用的操作。
 */
export function planInterruptedTurnRecovery(
  events: readonly LiriEvent[],
  options: RecoveryPlanOptions = {}
): SessionEventInput[] {
  const replay = replaySessionEvents(events);
  const openTurnId = replay.state.openTurnId;
  const tracker = new RecoveryEventTracker();
  for (const event of events) tracker.applyEvent(event);
  const openRequests = [...replay.state.requestOpen]
    .sort((a, b) => a - b)
    .map((requestId) => {
      const turn = tracker.getRequestTurn(requestId);
      return {
        requestId,
        ...(turn !== undefined ? { turn } : {}),
      };
    });
  if (openTurnId === null && openRequests.length === 0) return [];
  // 挂起轮不写 turn/end（审批/等待输入中的合法未闭合），也不补工具/请求终态
  if (replay.state.suspendedTurnId !== null) return [];

  const now = options.now ?? Date.now();
  const specs = planRecoveryClosers({
    openTurns: openTurnId !== null ? [openTurnId] : [],
    openRequests,
    openToolCalls: openTurnId !== null ? tracker.getOpenToolCalls() : [],
    toolResultText: options.toolResultText ?? INTERRUPTED_TOOL_RESULT_TEXT,
    turnFinishReason: RECOVERY_TURN_FINISH_REASON,
    terminationReason: options.terminationReason ?? RECOVERY_TERMINATION_REASON,
    toolFailureKind: INTERRUPTED_TOOL_FAILURE_KIND,
  });
  return specs.map((spec) => ({
    type: spec.type,
    time: now,
    data: spec.data,
  })) as SessionEventInput[];
}

export async function applyRecoveryPlan(
  handle: SessionHandle,
  plan: readonly SessionEventInput[]
): Promise<SessionAppendResult[]> {
  const results: SessionAppendResult[] = [];
  for (const event of plan) {
    results.push(await handle.append(event));
  }
  for (let i = 0; i < plan.length; i += 1) {
    const event = plan[i];
    const result = results[i];
    if (!event || !result?.ok || event.type !== 'turn/end') continue;
    const data = event.data as
      | { synthetic?: unknown; terminationReason?: unknown }
      | undefined;
    if (data?.synthetic === true) {
      recordSyntheticInterrupt(
        typeof data.terminationReason === 'string'
          ? data.terminationReason
          : 'interrupted'
      );
    }
  }
  return results;
}

export interface RecoveryExecutionResult {
  planned: number;
  appended: number;
  results: SessionAppendResult[];
}

/**
 * 读侧扫描后按需打开写句柄应用 closer；无待恢复项时**不打开写句柄**。
 */
export async function recoverInterruptedTurns(
  port: SessionPersistencePort,
  sessionId: string,
  options: RecoveryPlanOptions = {}
): Promise<RecoveryExecutionResult> {
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) {
      events.push(event);
    }
  } finally {
    await reader.close();
  }
  const plan = planInterruptedTurnRecovery(events, options);
  if (plan.length === 0) {
    return { planned: 0, appended: 0, results: [] };
  }
  const handle = await port.openForWrite(sessionId);
  try {
    const results = await applyRecoveryPlan(handle, plan);
    await handle.flush();
    const appended = results.filter((r) => r.ok).length;
    if (appended !== plan.length) {
      throw new SessionFormatUnsupportedError(
        `recovery closer append failed: ${JSON.stringify(results)}`
      );
    }
    for (let i = 0; i < plan.length; i += 1) {
      const input = plan[i];
      const result = results[i];
      if (!input || !result?.ok) continue;
      broadcastSessionEvent({
        type: input.type,
        schemaVersion: input.schemaVersion ?? 1,
        seq: result.seq,
        time: input.time,
        sessionId,
        data: input.data,
      } as LiriEvent);
    }
    return { planned: plan.length, appended, results };
  } finally {
    await handle.close();
  }
}
