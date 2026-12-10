/**
 * ReAct 循环台账写入（P1-1，2026-12-03；R04-001 行数拆分）
 */
import {
  getLoopRunStore,
  mapTerminationToStopReason,
} from '@openliri/infra/system/loopRuns';

export interface ReactLoopRunInput {
  sessionId: string;
  startedAt: number;
  reason: string | undefined;
  iteration: number;
}

/** 一次 ReAct 运行结束写一行 `loop_runs`（fail-open：内部只 warn） */
export function recordReactLoopRun(input: ReactLoopRunInput): void {
  void getLoopRunStore().record({
    loopType: 'react',
    loopKey: input.sessionId,
    sessionId: input.sessionId,
    stopReason: mapTerminationToStopReason(input.reason),
    // P1：原始原因供写入侧精确派生 facet（awaiting_approval 与「跳过」共用 loop_blocked）
    ...(input.reason ? { terminationReason: input.reason } : {}),
    triggerKind: 'chat',
    startedAt: input.startedAt,
    endedAt: Date.now(),
    // P4：原始原因由 record() 统一并入 metadata（此处不重复写，避免两条路径语义不一）
    metadata: {
      iteration: input.iteration,
    },
  });
}
