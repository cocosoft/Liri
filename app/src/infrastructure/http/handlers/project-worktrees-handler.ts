/**
 * Phase 4.5：项目工作树状态端点。
 *
 * GET /v1/projects/:id/worktrees
 * 返回主工作树（Local）与 linked worktree 列表（branch/head/isMain/exists/dirty）。
 */
import type http from 'http';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { json, readBody } from './handler-utils';

/** POST /v1/projects/:id/worktrees/handoff —— 把 linked worktree 改动回灌主项目 */
export async function handleHandoffProjectWorktree(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: { path?: unknown };
    try {
      body = JSON.parse(raw || '{}') as typeof body;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (typeof body.path !== 'string' || body.path.length === 0) {
      json(res, 400, { error: '缺少工作树 path' });
      return;
    }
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
    const result = await port.projectWorktreeHandoff(sandboxPath, body.path);
    if (!result.ok) {
      json(res, 409, {
        error: result.error ?? result.message,
        message: result.message,
        ...(result.diff ? { diff: result.diff } : {}),
      });
      return;
    }
    json(res, 200, result);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktree_handoff',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '移交工作树失败' },
      });
    }
  }
}

/** POST /v1/projects/:id/worktrees/remove —— 安全清理干净工作树（脏树拒绝） */
export async function handleRemoveProjectWorktree(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: { path?: unknown; snapshot?: unknown };
    try {
      body = JSON.parse(raw || '{}') as typeof body;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (typeof body.path !== 'string' || body.path.length === 0) {
      json(res, 400, { error: '缺少工作树 path' });
      return;
    }
    if (body.snapshot !== undefined && typeof body.snapshot !== 'boolean') {
      json(res, 400, { error: 'snapshot 必须是布尔值' });
      return;
    }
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
    const result = await port.projectWorktreeRemove(sandboxPath, body.path, {
      snapshot: body.snapshot === true,
    });
    if (!result.ok) {
      json(res, 409, {
        error: result.error ?? result.message,
        message: result.message,
      });
      return;
    }
    json(res, 200, result);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktree_remove',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '清理工作树失败' },
      });
    }
  }
}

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
