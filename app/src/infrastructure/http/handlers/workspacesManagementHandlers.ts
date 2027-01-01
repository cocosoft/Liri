/**
 * 工作区基础/会话/工作项 HTTP 处理器（P2 切片 55 / issue #1810 自 workspaces-handlers.ts 抽出）
 */
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import type { SessionInfo } from '@modules/runtime/api/CoreAPI';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { getLogger } from '@openliri/infra/monitoring';
import { updateWorkspaceSessionLedger } from './session-handlers-utils';

const logger = getLogger('http:workspaces');

export async function getWorkspaceContext(wsPath: string) {
  return (await getCoreAPI().getWorkspaceOpsPort()).getWorkspaceContext(wsPath);
}

/** C1（D-115）：任务存储（单例）经端口取用，并 `initialize()` 就绪（原逐 handler 手调） */
export async function getTaskStore() {
  const store = await (await getCoreAPI().getWorkspaceOpsPort()).getTaskStore();
  await store.initialize();
  return store;
}

// ========== Workspaces Handlers ==========

export async function handleListWorkspaces(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 2026-09-30（台账 D-85，C1「口径 C」）：改经 CoreAPI 门面，消除 service → app 跨层引用
    const entries = await getCoreAPI().listWorkspaceEntries();

    const workspaces = entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      createdAt: new Date(entry.createdAt).getTime(),
      updatedAt: new Date(entry.updatedAt).getTime(),
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(workspaces));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (_err) {
        handleError(_err, {
          module: 'infrastructure:http:handlers:workspaces-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

// ========== Workspace Session Handlers ==========

/**
 * 删除工作空间（物理目录 + .workspace.json 元数据）
 * DELETE /v1/workspaces/:id
 * 前端「删除项目 / 撤销创建」在 deleteProject 后调用，清理本地工作空间目录残留
 * （此前后端无此路由 → 404 → workspaceSlice 仅 warn 并清前端状态，目录残留）。
 */
export async function handleDeleteWorkspace(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const entries = await getCoreAPI().listWorkspaceEntries();
    const entry = entries.find((e) => e.id === workspaceId);

    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '工作空间不存在' } }));
      return;
    }

    await getCoreAPI().deleteWorkspace(entry.path);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'workspace_delete',
    });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (_err) {
        handleError(_err, {
          module: 'infrastructure:http:handlers:workspaces-handlers',
          action: 'responseAlreadyEnded',
        });
      }
    }
  }
}

/**
 * 列出工作空间下的所有会话
 * GET /v1/workspaces/:id/sessions
 */
export async function handleListWorkspaceSessions(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const sessions = await coreAPI.listSessions();

    // 过滤出属于该工作空间的会话
    const workspaceSessions = sessions.filter(
      (s: SessionInfo) => s.metadata?.workspaceId === workspaceId
    );

    const result = workspaceSessions.map((s: SessionInfo) => ({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: s.messageCount || 0,
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'workspace_session_list',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list workspace sessions',
      });
    }
  }
}

/**
 * 为工作空间创建会话
 * POST /v1/workspaces/:id/sessions
 */
export async function handleCreateWorkspaceSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { title, mode = 'plan' } = JSON.parse(body || '{}');

    const coreAPI = getCoreAPI();
    const metadata = {
      workspaceId,
      workMode: mode,
      type: 'workspace',
      projectId: workspaceId,
    };
    const session = await coreAPI.createSession({
      title: title || `Workspace Session - ${workspaceId}`,
      metadata,
    });
    // #2829：补齐项目 sessionIds 账本并广播，与标准会话创建路径同口径
    await updateWorkspaceSessionLedger(session.id, metadata, 'attach');
    ctx.broadcastEvent?.('session:created', { id: session.id });
    ctx.broadcastEvent?.('project:changed', {
      action: 'session_created',
      projectId: workspaceId,
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: session.id,
        title: session.title,
        workspaceId,
        mode,
        createdAt: session.createdAt,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'workspace_session_create',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create workspace session',
      });
    }
  }
}

// ========== Work Items Handlers ==========

/**
 * 列出工作空间的工作项
 * GET /v1/workspaces/:id/items
 */
export async function handleListWorkItems(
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
    const store = wsCtx.getWorkItemStore();
    const items = store.list(workspaceId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(items));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'work_items_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list work items',
      });
    }
  }
}

/**
 * 创建或更新工作项
 * POST /v1/workspaces/:id/items
 */
export async function handleCreateWorkItem(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const {
      title,
      description,
      type = 'task',
      tags,
      priority,
      sessionId,
    } = JSON.parse(body || '{}');

    if (!title) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'title is required' } }));
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getWorkItemStore();
    const item = store.create({
      workspaceId,
      title,
      description,
      type,
      tags,
      priority,
      sessionId,
    });

    logger.info(`工作项已创建: ${title}`, { workspaceId, itemId: item.id });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'work_item_create',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create work item',
      });
    }
  }
}

/**
 * 更新工作项状态
 * PATCH /v1/workspaces/:id/items/:itemId
 */
export async function handleUpdateWorkItem(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  itemId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const updates = JSON.parse(body || '{}') as Record<string, unknown>;

    // E-4 修复：work item status 白名单 + tags 数组校验（原实现透传任意值入库）
    const WORK_ITEM_STATUSES = [
      'pending',
      'running',
      'paused',
      'review',
      'done',
      'failed',
    ] as const;
    if (
      updates.status !== undefined &&
      !WORK_ITEM_STATUSES.includes(
        updates.status as (typeof WORK_ITEM_STATUSES)[number]
      )
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '非法工作项状态' } }));
      return;
    }
    if (updates.tags !== undefined && !Array.isArray(updates.tags)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tags 必须是数组' } }));
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getWorkItemStore();
    const updated = store.update(itemId, updates);

    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Work item not found' } }));
      return;
    }

    logger.info(`工作项已更新: ${updated.title}`, {
      itemId,
      status: updated.status,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'work_item_update',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update work item',
      });
    }
  }
}

// ========== .liri/ 配置 Handlers ==========

/**
 * 删除工作项
 * DELETE /v1/workspaces/:id/items/:itemId
 *
 * 2026-10-23：前端 `workspaceService.deleteWorkItem` 一直打这个端点，但后端此前
 * **没有对应 handler / route** ⇒ UI 删除工作项必然 404。本方法补齐契约。
 */
export async function handleDeleteWorkItem(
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
    const store = wsCtx.getWorkItemStore();
    const deleted = store.delete(itemId);

    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Work item not found' } }));
      return;
    }

    logger.info(`工作项已删除: ${itemId}`, { workspaceId });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'work_item_delete',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to delete work item',
      });
    }
  }
}

/**
 * 根据 workspaceId 解析工作空间的文件系统路径
 */
export async function resolveWorkspacePath(
  workspaceId: string
): Promise<string | null> {
  try {
    // 2026-09-30（台账 D-85，C1「口径 C」）：改经 CoreAPI 门面，消除 service → app 跨层引用
    return await getCoreAPI().getWorkspacePath(workspaceId);
  } catch (_err) {
    return null;
  }
}

/**
 * 检测 .liri/ 目录
 * GET /v1/workspaces/:id/liri/detect
 */
export async function handleDetectLiriDir(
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

    const result = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).detectLiriDir(wsPath);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'liri_detect' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to detect .liri directory',
      });
    }
  }
}

/**
 * 初始化 .liri/ 目录结构
 * POST /v1/workspaces/:id/liri/init
 */
export async function handleInitLiriDir(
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
    wsCtx.init();

    const result = wsCtx.detect();

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'liri_init' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to initialize .liri directory',
      });
    }
  }
}

/**
 * 获取工作空间配置摘要
 * GET /v1/workspaces/:id/config
 */
