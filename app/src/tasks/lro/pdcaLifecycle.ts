import { resolveAuditStore } from './portResolvers.js';
import { handleError } from '@openliri/infra/error';
/**
 * PDCA 生命周期记录 + 循环台账（P1-1，2026-12-03；R04-001 行数拆分）
 *
 * 从 `LongRunningTaskOrchestrator._recordLifecycle` 外移：内存轨迹、审计转发与
 * `loop_runs` 终态写入**同一入口**，避免三处各写一份判定。
 */
import type { LifecyclePhase, LifecycleTracker } from '../LifecycleTracker';
import { TaskStatus } from '../types';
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

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * lifecycleAudit — 生命周期记录与审计转发（从编排器外移以守住 R04-001 行数上限）
 *
 * 原为 `LongRunningTaskOrchestrator` 的 `_recordLifecycle` / `_flushLifecycleAudit`：
 * 内存轨迹（`LifecycleTracker` 纯内存不改）+ fire-and-forget 审计转发
 * `task_audit_log`（复用 `SqliteTaskStore.writeAuditLog`）。
 *
 * 不把 sqlite 依赖塞进 `LifecycleTracker`，也不在编排器直注 store —— 本模块即那条转发缝。
 */

/**
 * 记录一条生命周期事件，并异步转发审计日志。
 *
 * `event_type` = lifecycle phase（created/started/progress/finalized），终态语义由
 * status 表达（completed/failed/killed 等）；old_status 取前一事件状态。
 */
export function recordLifecycle(input: {
  taskId: string;
  lifecycle: LifecycleTracker;
  phase: LifecyclePhase;
  status: TaskStatus;
  detail?: string;
  roleId?: string;
}): void {
  const { taskId, lifecycle, phase, status, detail, roleId } = input;
  lifecycle.record(phase, status, detail, roleId);
  const history = lifecycle.getHistory();
  const prev = history.length >= 2 ? history[history.length - 2] : undefined;
  void flushLifecycleAudit(
    taskId,
    phase,
    status,
    prev ? (prev.status as string) : null
  );
}

/** 审计转发（fire-and-forget；失败降级日志，不阻塞主流程） */
async function flushLifecycleAudit(
  taskId: string,
  phase: string,
  status: TaskStatus,
  oldStatus: string | null
): Promise<void> {
  try {
    const store = await resolveAuditStore();
    if (!store) return;
    await store.writeAuditLog({
      taskId,
      eventType: phase,
      oldStatus,
      newStatus: status as string,
      timestamp: Date.now(),
    });
  } catch (err) {
    await handleError(err, {
      module: 'tasks:longRunning',
      action: 'lifecycleAuditForward',
      context: { taskId, phase, status: String(status) },
    });
  }
}
