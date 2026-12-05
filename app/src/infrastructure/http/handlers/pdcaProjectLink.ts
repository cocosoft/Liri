// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * pdcaProjectLink —— `/v1/pdca/start` 的**项目关联旁路**（P0-1 / §7.2）。
 *
 * 关联失败**不得**阻塞编排启动：此处只返回布尔并记 `warn`（含 projectId / taskId /
 * 原因），由调用方继续启动流程。抽成独立函数便于直驱失败路径测试。
 */
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('pdca:project-link');

/** 关联所需的最小 ProjectStore 面（测试可注入） */
export interface ProjectPdcaLinker {
  addPdca(projectId: string, taskId: string): unknown;
}

/**
 * 把编排 taskId 关联到项目。
 *
 * @param resolveStore 取 Store 的异步入口（端口不可用也会抛，同样按失败处理）
 * @returns `true` = 已关联；`false` = 失败（已记 warn，调用方继续启动）
 */
export async function linkPdcaToProject(
  resolveStore: () => Promise<ProjectPdcaLinker>,
  projectId: string,
  taskId: string
): Promise<boolean> {
  try {
    const store = await resolveStore();
    store.addPdca(projectId, taskId);
    return true;
  } catch (e) {
    // 关联失败不影响编排启动，但必须留痕（不静默吞错）
    logger.warn('pdca:project_link_failed', {
      projectId,
      taskId,
      error: String(e),
    });
    return false;
  }
}
