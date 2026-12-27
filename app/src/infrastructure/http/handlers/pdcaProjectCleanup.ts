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

/** 项目级单活跃门禁的选中结果（附检查点状态，供启动接口原样回执） */
export interface ActiveProjectPdcaTaskRef extends ProjectPdcaTaskRef {
  status?: string;
}

/** 项目级中止原因（写入 checkpoint 的 `abortedBy`，供审计区分） */
export type ProjectPdcaAbortReason =
  | 'project_deleted'
  | 'project_completed'
  | 'project_archived';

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
 * 项目级单活跃门禁（2026-12-05，方案 §5.7 可选后续）。
 *
 * 跨标签页/快速双击时，前端门禁可能同时通过；第二个 `/v1/pdca/start` 在此直接复用
 * 已有编排（返回 200 + 既有 taskId），不再创建第二条。优先返回**主链** taskId
 * （`pdca_<base36>`；阶段子任务带 `_<stage>` 后缀，前端会再归并）。
 *
 * 如实边界：检查与创建之间仍有极窄窗口（无项目级锁）；前端门禁 + session 幂等是
 * 主防线，本函数用于收窄跨标签页竞态，不宣称严格串行。
 */
export function pickActiveProjectPdcaTask(
  index: ReadonlyMap<string, Record<string, unknown>>,
  projectId: string,
  sets: Pick<PdcaStatusSetsDto, 'terminal' | 'terminalPhases'>
): ActiveProjectPdcaTaskRef | null {
  const active = selectActiveProjectPdcaTasks(index, projectId, sets);
  if (active.length === 0) return null;
  // 主链形如 pdca_<base36>（2 段）；阶段子任务为 3 段。没有主链时回退首条（不造假）。
  const picked =
    active.find((task) => task.taskId.split('_').length === 2) ?? active[0];
  const checkpoint = index.get(picked.taskId) ?? {};
  return {
    ...picked,
    ...(typeof checkpoint.status === 'string' && checkpoint.status
      ? { status: checkpoint.status }
      : {}),
  };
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
