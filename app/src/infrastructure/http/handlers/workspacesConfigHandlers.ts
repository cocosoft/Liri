/**
 * 工作区配置/规则/变更集 HTTP 处理器（P2 切片 55 / issue #1810 自 workspaces-handlers.ts 抽出）
 */
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import {
  getWorkspaceContext,
  resolveWorkspacePath,
} from './workspacesManagementHandlers';

export async function handleGetWorkspaceConfig(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const summary = wsCtx.getSummary();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(summary));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'liri_config_get' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get workspace config',
      });
    }
  }
}

/**
 * 更新工作空间配置
 * PUT /v1/workspaces/:id/config
 */
export async function handleUpdateWorkspaceConfig(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const body = await ctx.readRequestBody(req);
    const updates = JSON.parse(body || '{}');

    const wsCtx = await getWorkspaceContext(wsPath);
    const merged = wsCtx.updateConfig(updates);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(merged));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'liri_config_update',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update workspace config',
      });
    }
  }
}

/**
 * 获取工作空间规则
 * GET /v1/workspaces/:id/rules
 */
export async function handleGetWorkspaceRules(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const rules = wsCtx.loadRules();

    res.writeHead(200, { 'Content-Type': 'text/markdown' });
    res.end(rules);
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'liri_rules_get' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get workspace rules',
      });
    }
  }
}

/**
 * 更新工作空间规则
 * PUT /v1/workspaces/:id/rules
 */
export async function handleUpdateWorkspaceRules(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const body = await ctx.readRequestBody(req);
    const { content } = JSON.parse(body || '{}');

    if (content === undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'content is required' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    wsCtx.saveRules(content);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'liri_rules_update',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update workspace rules',
      });
    }
  }
}

// ========== 变更集 Handlers ==========

/**
 * 列出工作项的变更集
 * GET /v1/workspaces/:id/items/:itemId/changesets
 */
export async function handleListChangeSets(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  itemId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getChangeSetStore();
    const changesets = store.listByWorkItem(itemId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(changesets));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'changesets_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list change sets',
      });
    }
  }
}

/**
 * 创建变更集
 * POST /v1/workspaces/:id/items/:itemId/changesets
 */
export async function handleCreateChangeSet(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  itemId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { description, files } = JSON.parse(body || '{}');

    if (!description) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'description is required' } })
      );
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getChangeSetStore();
    const changeset = store.create({ workItemId: itemId, description, files });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(changeset));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'changesets_create',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create change set',
      });
    }
  }
}

/**
 * 获取变更集详情
 * GET /v1/workspaces/:id/changesets/:changesetId
 */
export async function handleGetChangeSet(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  changesetId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getChangeSetStore();
    const changeset = store.get(changesetId);

    if (!changeset) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Change set not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(changeset));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'changesets_get' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get change set',
      });
    }
  }
}

/**
 * 添加文件变更到变更集
 * POST /v1/workspaces/:id/changesets/:changesetId/files
 */
export async function handleAddFileChange(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  changesetId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { path, change, additions, deletions } = JSON.parse(body || '{}');

    if (!path || !change) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'path and change are required' } })
      );
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getChangeSetStore();
    const updated = store.recordFileChange(
      changesetId,
      path,
      change,
      additions,
      deletions
    );

    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Change set not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'changesets_add_file',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to add file change',
      });
    }
  }
}

/**
 * 更新变更集状态（审核）
 * PATCH /v1/workspaces/:id/changesets/:changesetId
 */
export async function handleUpdateChangeSet(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  changesetId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { status } = JSON.parse(body || '{}');

    if (!status) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'status is required' } }));
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getChangeSetStore();
    const updated = store.updateStatus(changesetId, status);

    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Change set not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'changesets_update',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update change set',
      });
    }
  }
}

/**
 * 获取变更集统计摘要
 * GET /v1/workspaces/:id/changesets/:changesetId/summary
 */
export async function handleGetChangeSetSummary(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  changesetId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getChangeSetStore();
    const summary = store.getSummary(changesetId);

    if (!summary) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Change set not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(summary));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'changesets_summary',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get change set summary',
      });
    }
  }
}

// ========== Project Handlers ==========

/**
 * 列出工作空间中的项目
 * GET /v1/workspaces/:id/projects
 */
