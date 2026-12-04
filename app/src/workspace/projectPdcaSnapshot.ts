// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-4（2026-12-05）：把编排阶段快照写入项目元数据。
 *
 * 写入点：`pdca:stage:*` 事件（见 `tasks/PdcaLiveEvents.ts`）。
 * 读取点：项目上下文注入（`context/promptSections/projectContextParts.ts`），
 * **不**在 prompt 组装期做远程查询。
 *
 * 失败不阻塞编排：只记 warn 日志（CS03：可观测旁路，不影响主流程）。
 */
import { resolveDataDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { createProjectStore } from './ProjectStore';
import { WorkItemStore } from './WorkItemStore';

const logger = getLogger('workspace:pdcaSnapshot');

export interface ProjectPdcaSnapshotInput {
  projectId: string;
  taskId?: string;
  stage?: string;
  status?: string;
  awaitingApproval?: boolean;
  failed?: boolean;
}

/** 同步写入（ProjectStore 为文件同步读写）；调用方可直接 fire-and-forget */
export function persistProjectPdcaSnapshot(
  input: ProjectPdcaSnapshotInput
): void {
  try {
    const dataDir = resolveDataDir();
    const store = createProjectStore(dataDir, new WorkItemStore(dataDir));
    store.setPdcaSnapshot(input.projectId, {
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.status ? { status: input.status } : {}),
      awaitingApproval: input.awaitingApproval === true,
      ...(input.failed ? { lastFailedAt: new Date().toISOString() } : {}),
    });
  } catch (e) {
    logger.warn('项目编排快照写入失败', {
      projectId: input.projectId,
      taskId: input.taskId,
      error: String(e),
    });
  }
}
