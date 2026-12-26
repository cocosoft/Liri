/**
 * Phase 4.5：项目工作树状态端点。
 *
 * GET /v1/projects/:id/worktrees
 * 返回主工作树（Local）与 linked worktree 列表（branch/head/isMain/exists/dirty）。
 */
import type http from 'http';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { json } from './handler-utils';

export async function handleListProjectWorktrees(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const port = await getCoreAPI().getWorkspaceOpsPort();
    const store = await port.getProjectStore();
    const project = store.get(projectId);
    if (!project) {
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const sandboxPath = project.sandboxPath;
    if (typeof sandboxPath !== 'string' || sandboxPath.length === 0) {
      json(res, 400, { error: '项目缺少 sandboxPath' });
      return;
    }
    const result = await port.projectWorktrees(sandboxPath);
    json(res, 200, { projectId, ...result });
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktrees',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '获取项目工作树失败' },
      });
    }
  }
}
