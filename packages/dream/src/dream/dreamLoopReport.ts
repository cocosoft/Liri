/**
 * Dream 循环台账（P1-1，2026-12-03）
 *
 * 梦境周期一次运行 = 一行 `loop_runs`（append-only）：写在这里而不是散落在
 * `UnifiedDreamCycle` 的多个 return 点，保证结论映射只有一个派生点。
 */
import {
  getLoopRunStore,
  mapTerminationToStopReason,
  type LoopStopReason,
} from '@openliri/infra/system/loopRuns';
import type { DreamCycleRecord, DreamCycleStatus } from './types.js';

/**
 * 梦境周期结论 → 统一循环停止原因。
 *
 * `skipped` 不是失败（门槛/节流/锁跳过），但也没有真正执行 ⇒ 记 `blocked`，
 * 由 `metadata.status` 保留细粒度结论。
 *
 * 2026-12-11：改为**复用 facet 单一派生点**（`mapTerminationToStopReason`）——
 * 旧实现自写 switch 且 `partial` 记 `loop_error`，与 `record()` 按 `terminationReason`
 * 重算 facet 的口径冲突（同一事实两套判据，写入时被静默改写）。
 */
export function stopReasonForDreamStatus(
  status: DreamCycleStatus
): LoopStopReason {
  return mapTerminationToStopReason(status);
}

export interface DreamCycleRunInput {
  cycleId: string;
  source: DreamCycleRecord['triggerSource'];
  status: DreamCycleStatus;
  startedAt: number;
  endedAt: number;
  sessionsProcessed: number;
  insights: number;
  errors: number;
  /** P1-2：失败统一分类（transient / rate_limit / permanent；成功周期缺省） */
  failureClass?: string;
  /** 阶段级重试次数（各阶段「尝试次数 - 1」之和；无重试缺省 0） */
  retries?: number;
  /** 发生过重试的阶段 → 尝试次数（仅 >1 的阶段） */
  stageAttempts?: Record<string, number>;
  /** 跨进程续跑：来源失败周期 id（本周期直接跳到 Write） */
  resumedFrom?: string;
}

/** 记录一次梦境周期（fail-open：写失败只 warn，不影响周期收尾） */
export function recordDreamCycleRun(input: DreamCycleRunInput): void {
  void getLoopRunStore().record({
    loopType: 'dream',
    loopKey: input.cycleId,
    stopReason: stopReasonForDreamStatus(input.status),
    // P4：本地状态作为原始原因（skipped / partial 不再只能按粗桶猜）
    terminationReason: input.status,
    triggerKind: input.source === 'manual' ? 'manual' : 'system',
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    retries: input.retries ?? 0,
    metadata: {
      status: input.status,
      sessionsProcessed: input.sessionsProcessed,
      insights: input.insights,
      errors: input.errors,
      ...(input.failureClass ? { failureClass: input.failureClass } : {}),
      ...(input.stageAttempts && Object.keys(input.stageAttempts).length > 0
        ? { stageAttempts: input.stageAttempts }
        : {}),
      ...(input.resumedFrom ? { resumedFrom: input.resumedFrom } : {}),
    },
  });
}
