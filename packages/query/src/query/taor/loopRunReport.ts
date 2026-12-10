/**
 * TAOR 循环台账写入（P1-1，2026-12-03；R04-001 行数拆分）
 */
import {
  getLoopRunStore,
  mapTerminationToStopReason,
} from '@openliri/infra/system/loopRuns';

export interface TaorLoopRunInput {
  sessionId: string;
  startedAt: number;
  reason: string | undefined;
}

/** 一次 TAOR 运行结束写一行 `loop_runs`（fail-open：内部只 warn） */
export function recordTaorLoopRun(
  sessionId: string,
  startedAt: number,
  reason: string | undefined,
  roleId?: string
): void {
  void getLoopRunStore().record({
    loopType: 'taor',
    loopKey: sessionId,
    sessionId,
    ...(roleId ? { roleId } : {}),
    stopReason: mapTerminationToStopReason(reason),
    // P1：原始原因供写入侧精确派生 facet（awaiting_approval 与「跳过」共用 loop_blocked）
    ...(reason ? { terminationReason: reason } : {}),
    triggerKind: 'system',
    startedAt: startedAt || Date.now(),
    endedAt: Date.now(),
    metadata: { terminationReason: reason ?? null },
  });
}
