/**
 * PDCA 生命周期记录 + 循环台账（P1-1，2026-12-03；R04-001 行数拆分）
 *
 * 从 `LongRunningTaskOrchestrator._recordLifecycle` 外移：内存轨迹、审计转发与
 * `loop_runs` 终态写入**同一入口**，避免三处各写一份判定。
 */
import type { LifecyclePhase, LifecycleTracker } from '../LifecycleTracker';
import { TaskStatus } from '../types';
import { recordLifecycle } from './lifecycleAudit';
import { roleIdForPdcaPhase } from '@openliri/agent/pdcaRoles';
import {
  getLoopRunStore,
  type LoopStopReason,
} from '@openliri/infra/system/loopRuns';

export type { LoopStopReason } from '@openliri/infra/system/loopRuns';

export interface PdcaLifecycleInput {
  taskId: string;
  lifecycle: LifecycleTracker;
  phase: LifecyclePhase;
  status: TaskStatus;
  detail?: string;
  /** PDCA 阶段（用于派生角色；`phase==='created'` 时不派生） */
  pdcaPhase: string;
  /** 终态停止原因（仅 finalized 使用；缺省按 status 派生） */
  stopReason?: LoopStopReason;
  sessionId?: string;
  /** P3：外层循环的 loop_key（阶段链 taskId）；只有内层 PDCA 才传 */
  parentLoopKey?: string;
  policyVersion?: string;
  startedAt: number;
}

/** 记录一次 PDCA 生命周期事件；`finalized` 时同时落 `loop_runs`（fail-open） */
export function recordPdcaLifecycle(input: PdcaLifecycleInput): void {
  const roleId =
    input.phase === 'created'
      ? undefined
      : (roleIdForPdcaPhase(input.pdcaPhase) ?? undefined);

  recordLifecycle({
    taskId: input.taskId,
    lifecycle: input.lifecycle,
    phase: input.phase,
    status: input.status,
    detail: input.detail,
    roleId,
  });

  if (input.phase !== 'finalized') return;
  void getLoopRunStore().record({
    loopType: 'pdca',
    loopKey: input.taskId,
    ...(input.parentLoopKey ? { parentLoopKey: input.parentLoopKey } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(roleId ? { roleId } : {}),
    stopReason:
      input.stopReason ??
      (input.status === TaskStatus.COMPLETED ? 'loop_completed' : 'loop_error'),
    triggerKind: 'pdca',
    ...(input.policyVersion ? { policyVersion: input.policyVersion } : {}),
    startedAt: input.startedAt,
    endedAt: Date.now(),
    metadata: { status: input.status, detail: input.detail ?? null },
  });
}
