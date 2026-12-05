// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 项目删除时的编排清理（P2-5，2026-12-05）。
 *
 * 策略：**中止在飞编排，保留审计数据**。
 * - 非终态 PDCA：有编排器 ⇒ `abort()`；无编排器 ⇒ 就地落 `abort` 检查点；
 * - checkpoint / workitem **不物理删除**（保留审计与失败复盘）；
 * - 清理失败不影响项目删除主流程（只记 warn）。
 *
 * 放在 infrastructure handlers 层，只依赖 `TaskOpsPort`，避免 handlers 互相引用。
 */
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { getLogger } from '@openliri/infra/monitoring';
import type { PdcaStatusSetsDto } from '@openliri/service/runtime/api/taskOpsPorts';
import { broadcastEvent } from './handler-utils';

const logger = getLogger('project:pdcaCleanup');

export interface ProjectPdcaTaskRef {
  taskId: string;
  workItemId?: string;
}

/** 项目级中止原因（写入 checkpoint 的 `abortedBy`，供审计区分） */
export type ProjectPdcaAbortReason = 'project_deleted' | 'project_completed';

/**
 * 纯选择器：从检查点索引中挑出该项目下**非终态**的 PDCA 任务。
 *
 * 终态判定两个字段并用（与 `handlePdcaAbortTask` 同口径）：任一为终态即跳过。
 */
export function selectActiveProjectPdcaTasks(
  index: ReadonlyMap<string, Record<string, unknown>>,
  projectId: string,
  sets: Pick<PdcaStatusSetsDto, 'terminal' | 'terminalPhases'>
): ProjectPdcaTaskRef[] {
  const result: ProjectPdcaTaskRef[] = [];
  for (const [taskId, ck] of index) {
    if (ck.projectId !== projectId) continue;
    const status = typeof ck.status === 'string' ? ck.status : undefined;
    const phase = typeof ck.phase === 'string' ? ck.phase : undefined;
    const terminal =
      (status !== undefined && sets.terminal.has(status)) ||
      (phase !== undefined && sets.terminalPhases.has(phase));
    if (terminal) continue;
    result.push({
      taskId,
      ...(typeof ck.workItemId === 'string' && ck.workItemId
        ? { workItemId: ck.workItemId }
        : {}),
    });
  }
  return result;
}

/**
 * 中止项目下所有非终态编排。返回成功中止的数量。
 *
 * 外层失败（端口不可用等）由调用方决定是否记录；本函数对单个任务的失败只记 warn。
 */
export async function abortProjectPdcaTasks(
  projectId: string,
  reason: ProjectPdcaAbortReason
): Promise<number> {
  const port = await getCoreAPI().getTaskOpsPort();
  const [index, sets] = await Promise.all([
    port.getPdcaCheckpointIndex(),
    port.getPdcaStatusSets(),
  ]);

  let aborted = 0;
  for (const task of selectActiveProjectPdcaTasks(index, projectId, sets)) {
    try {
      const orchestrator = await port.getPdcaOrchestrator(task.taskId);
      if (orchestrator?.abort) {
        await orchestrator.abort();
      }
      const checkpoint = index.get(task.taskId) ?? {};
      await port.writePdcaCheckpoint(task.taskId, {
        ...checkpoint,
        phase: 'abort',
        status: 'abort',
        abortedBy: reason,
        abortedAt: new Date().toISOString(),
      });
      if (task.workItemId) {
        await port.syncPdcaWorkItemStatus(task.taskId, 'abort');
      }
      broadcastEvent('pdca:aborted', {
        taskId: task.taskId,
        projectId,
        reason,
      });
      aborted += 1;
    } catch (e) {
      logger.warn('project:pdca_abort_failed', {
        projectId,
        taskId: task.taskId,
        error: String(e),
      });
    }
  }
  return aborted;
}
