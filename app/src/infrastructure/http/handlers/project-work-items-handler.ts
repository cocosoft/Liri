/**
 * Phase 0.6：项目级工作项读写端点（替代旧 /v1/workspaces/:id/items）。
 *
 *   GET    /v1/projects/:id/items
 *   POST   /v1/projects/:id/items
 *   PATCH  /v1/projects/:id/items/:itemId
 *   DELETE /v1/projects/:id/items/:itemId
 *
 * 存储沿用项目沙箱 `.liri/workitems`（按项目 workspaceId 归属，兼容已迁移数据）。
 */
import type http from 'http';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { json, readBody } from './handler-utils';
import { isProjectSandboxInScope } from './projectSandboxScope';

const PROJECT_WORK_ITEM_STATUSES = [
  'pending',
  'running',
  'paused',
  'review',
  'done',
  'failed',
] as const;

interface ResolvedProjectWorkItems {
  store: {
    list(workspaceId: string): unknown;
    get(id: string): { workspaceId?: string } | null;
    create(data: Record<string, unknown>): unknown;
    update(id: string, data: Record<string, unknown>): unknown | null;
    delete(id: string): boolean;
  };
  workspaceId: string;
}

async function resolveProjectWorkItems(
  res: http.ServerResponse,
  projectId: string
): Promise<ResolvedProjectWorkItems | null> {
  const port = await getCoreAPI().getWorkspaceOpsPort();
  const store = await port.getProjectStore();
  const project = store.get(projectId);
  if (!project) {
    json(res, 404, { error: '项目不存在' });
    return null;
  }
  const sandboxPath = project.sandboxPath;
  if (typeof sandboxPath !== 'string' || sandboxPath.length === 0) {
    json(res, 400, { error: '项目缺少 sandboxPath' });
    return null;
  }
  if (!isProjectSandboxInScope(sandboxPath)) {
    json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
    return null;
  }
  const ctx = await port.getWorkspaceContext(sandboxPath);
  return {
    store: ctx.getWorkItemStore(),
    // #2837：以 projectId 作为工作项归属键，避免同 sandbox 多项目共享 default 键串数据
    workspaceId: projectId,
  };
}

export async function handleListProjectWorkItems(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const resolved = await resolveProjectWorkItems(res, projectId);
    if (!resolved) return;
    json(res, 200, resolved.store.list(resolved.workspaceId));
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_work_items_list',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, { error: '获取工作项失败' });
    }
  }
}

export async function handleCreateProjectWorkItem(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw || '{}') as Record<string, unknown>;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    const title = body.title;
    if (typeof title !== 'string' || title.trim().length === 0) {
      json(res, 400, { error: 'title is required' });
      return;
    }
    if (body.tags !== undefined && !Array.isArray(body.tags)) {
      json(res, 400, { error: 'tags 必须是数组' });
      return;
    }
    const resolved = await resolveProjectWorkItems(res, projectId);
    if (!resolved) return;
    const item = resolved.store.create({
      workspaceId: resolved.workspaceId,
      title: title.trim(),
      description: body.description,
      type: body.type ?? 'task',
      tags: body.tags,
      priority: body.priority,
      sessionId: body.sessionId,
    });
    json(res, 201, item);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_work_items_create',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, { error: '创建工作项失败' });
    }
  }
}

export async function handleUpdateProjectWorkItem(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  itemId: string
): Promise<void> {
  try {
    const raw = await readBody(req);
    let updates: Record<string, unknown>;
    try {
      updates = JSON.parse(raw || '{}') as Record<string, unknown>;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (
      updates.status !== undefined &&
      (typeof updates.status !== 'string' ||
        !PROJECT_WORK_ITEM_STATUSES.includes(
          updates.status as (typeof PROJECT_WORK_ITEM_STATUSES)[number]
        ))
    ) {
      json(res, 400, { error: '非法工作项状态' });
      return;
    }
    if (updates.tags !== undefined && !Array.isArray(updates.tags)) {
      json(res, 400, { error: 'tags 必须是数组' });
      return;
    }
    const resolved = await resolveProjectWorkItems(res, projectId);
    if (!resolved) return;
    const existing = resolved.store.get(itemId);
    if (!existing || existing.workspaceId !== resolved.workspaceId) {
      json(res, 404, { error: 'Work item not found' });
      return;
    }
    const updated = resolved.store.update(itemId, updates);
    if (!updated) {
      json(res, 404, { error: 'Work item not found' });
      return;
    }
    json(res, 200, updated);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_work_items_update',
      context: { projectId, itemId },
    });
    if (!res.headersSent) {
      json(res, 500, { error: '更新工作项失败' });
    }
  }
}

export async function handleDeleteProjectWorkItem(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  itemId: string
): Promise<void> {
  try {
    const resolved = await resolveProjectWorkItems(res, projectId);
    if (!resolved) return;
    const existing = resolved.store.get(itemId);
    if (!existing || existing.workspaceId !== resolved.workspaceId) {
      json(res, 404, { error: 'Work item not found' });
      return;
    }
    const deleted = resolved.store.delete(itemId);
    if (!deleted) {
      json(res, 404, { error: 'Work item not found' });
      return;
    }
    json(res, 200, { deleted: true });
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_work_items_delete',
      context: { projectId, itemId },
    });
    if (!res.headersSent) {
      json(res, 500, { error: '删除工作项失败' });
    }
  }
}
