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
import { replaySessionEvents } from '../state/sessionInvariant';
import { SessionFormatUnsupportedError } from '../contracts/sessionPersistenceContract';

export interface RecoveryPlanOptions {
  now?: number;
  terminationReason?: string;
}

export function planInterruptedTurnRecovery(
  events: readonly LiriEvent[],
  options: RecoveryPlanOptions = {}
): SessionEventInput[] {
  const replay = replaySessionEvents(events);
  const openTurnId = replay.state.openTurnId;
  if (openTurnId === null) return [];
  // 挂起轮不写 turn/end（审批/等待输入中的合法未闭合）
  if (replay.state.suspendedTurnId !== null) return [];
  return [
    {
      type: 'turn/end',
      time: options.now ?? Date.now(),
      data: {
        turn: openTurnId,
        finishReason: 'canceled',
        synthetic: true,
        terminationReason: options.terminationReason ?? 'interrupted',
      },
    },
  ];
}

export async function applyRecoveryPlan(
  handle: SessionHandle,
  plan: readonly SessionEventInput[]
): Promise<SessionAppendResult[]> {
  const results: SessionAppendResult[] = [];
  for (const event of plan) {
    results.push(await handle.append(event));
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
    return { planned: plan.length, appended, results };
  } finally {
    await handle.close();
  }
}
