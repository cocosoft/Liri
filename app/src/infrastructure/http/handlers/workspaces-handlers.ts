// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import type http from 'http';
// C1（2026-10-09）：工作区相关 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import type { SessionInfo } from '@modules/runtime/api/CoreAPI';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
// G-2/G（2026-10-11）：撞限响应复用非流式 chat 的**唯一映射**（429 + 真实码 + 上下文 + 放行入口）
import { mapChatErrorResponse, type ChatErrorBody } from './chat-handlers';
// C1（2026-09-30 D-115，`workspace` 域 P3）：工作空间配置 / 各 Store / 任务存储 / 类型位改经服务层端口
// （原具名导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import type {
  TaskNodeDto,
  TaskStatusDto,
} from '@openliri/service/runtime/api/workspaceOpsPorts';
import { LOCAL_REQUEST_BASE_URL, globalEventBus } from '@openliri/kernel';
import { isSafePathSegment as isSafeProjectId } from '@openliri/infra/environment';
import { updateWorkspaceSessionLedger } from './session-handlers-utils';

const logger = getLogger('http:workspaces');

const WORKSPACE_VALID_PROJECT_STATUSES = [
  'active',
  'paused',
  'completed',
  'archived',
] as const;
const WORKSPACE_WORK_ITEM_TYPES = [
  'task',
  'bug',
  'feature',
  'refactor',
  'docs',
  'decision',
  'pdca',
] as const;

function parseJsonObjectBody(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body || '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function sendBadRequest(res: http.ServerResponse, message: string): void {
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message } }));
}

/** C1（D-115）：工作空间上下文（配置 + 各 Store，**同一实例**耦合）经端口取用 */
async function getWorkspaceContext(wsPath: string) {
  return (await getCoreAPI().getWorkspaceOpsPort()).getWorkspaceContext(wsPath);
}

/** C1（D-115）：任务存储（单例）经端口取用，并 `initialize()` 就绪（原逐 handler 手调） */
async function getTaskStore() {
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

    // 过滤出属于该工作空间的会话（projectId 为权威，workspaceId 兜底）
    const workspaceSessions = sessions.filter(
      (s: SessionInfo) =>
        s.metadata?.projectId === workspaceId ||
        s.metadata?.workspaceId === workspaceId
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
    const WORKSPACE_ITEM_STATUSES = [
      'pending',
      'running',
      'paused',
      'review',
      'done',
      'failed',
    ] as const;
    if (
      updates.status !== undefined &&
      !WORKSPACE_ITEM_STATUSES.includes(
        updates.status as (typeof WORKSPACE_ITEM_STATUSES)[number]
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
export async function handleListProjects(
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
    const store = wsCtx.getProjectStore();
    const projects = store.list(workspaceId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(projects));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'projects_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list projects',
      });
    }
  }
}

/**
 * 创建项目
 * POST /v1/workspaces/:id/projects
 */
export async function handleCreateProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const { name, description, template, tags } = data;

    if (typeof name !== 'string' || !name.trim()) {
      sendBadRequest(res, 'name is required');
      return;
    }
    if (description !== undefined && typeof description !== 'string') {
      sendBadRequest(res, 'description must be a string');
      return;
    }
    if (
      template !== undefined &&
      (typeof template !== 'string' ||
        !(WORKSPACE_WORK_ITEM_TYPES as readonly string[]).includes(template))
    ) {
      sendBadRequest(res, 'template must be a valid work item type');
      return;
    }
    if (tags !== undefined && !isStringArray(tags)) {
      sendBadRequest(res, 'tags must be a string array');
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.create({
      workspaceId,
      name,
      description,
      template,
      tags,
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(project));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_create' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create project',
      });
    }
  }
}

/**
 * 获取项目详情
 * GET /v1/workspaces/:id/projects/:projectId
 */
export async function handleGetProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.get(projectId);

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(project));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_get' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get project',
      });
    }
  }
}

/**
 * 更新项目
 * PATCH /v1/workspaces/:id/projects/:projectId
 */
export async function handleUpdateProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const body = await ctx.readRequestBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const updates: Record<string, unknown> = {};
    for (const key of [
      'name',
      'description',
      'status',
      'tags',
      'template',
    ] as const) {
      if (data[key] !== undefined) updates[key] = data[key];
    }
    if (
      updates.name !== undefined &&
      (typeof updates.name !== 'string' || !updates.name.trim())
    ) {
      sendBadRequest(res, 'name must be a non-empty string');
      return;
    }
    if (
      updates.description !== undefined &&
      typeof updates.description !== 'string'
    ) {
      sendBadRequest(res, 'description must be a string');
      return;
    }
    if (
      updates.status !== undefined &&
      (typeof updates.status !== 'string' ||
        !(WORKSPACE_VALID_PROJECT_STATUSES as readonly string[]).includes(
          updates.status
        ))
    ) {
      sendBadRequest(res, 'status is invalid');
      return;
    }
    if (updates.tags !== undefined && !isStringArray(updates.tags)) {
      sendBadRequest(res, 'tags must be a string array');
      return;
    }
    if (
      updates.template !== undefined &&
      (typeof updates.template !== 'string' ||
        !(WORKSPACE_WORK_ITEM_TYPES as readonly string[]).includes(
          updates.template
        ))
    ) {
      sendBadRequest(res, 'template must be a valid work item type');
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const updated = store.update(projectId, updates);

    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_update' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update project',
      });
    }
  }
}

/**
 * 删除项目
 * DELETE /v1/workspaces/:id/projects/:projectId
 */
export async function handleDeleteProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const deleted = store.delete(projectId);

    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    // 2026-11-03：与 `DELETE /v1/projects/:id` 同口径 —— 通知进程内订阅者注销自主执行运行时
    globalEventBus.publish('project:deleted', { projectId });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_delete' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to delete project',
      });
    }
  }
}

/**
 * 获取项目看板
 * GET /v1/workspaces/:id/projects/:projectId/board
 */
export async function handleGetProjectBoard(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const board = store.buildBoard(projectId);

    if (!board) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(board));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_board' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get project board',
      });
    }
  }
}

/**
 * 获取项目级规则
 * GET /v1/workspaces/:id/projects/:projectId/rules
 */
export async function handleGetProjectRules(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.get(projectId);

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    const rules = store.getRules(projectId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content: rules }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_rules' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get project rules',
      });
    }
  }
}

/**
 * 更新项目级规则
 * PUT /v1/workspaces/:id/projects/:projectId/rules
 */
export async function handleUpdateProjectRules(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const body = await ctx.readRequestBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const content = data.content;

    if (typeof content !== 'string') {
      sendBadRequest(res, 'content (string) is required');
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.get(projectId);

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    store.saveRules(projectId, content);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'project_rules_update',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update project rules',
      });
    }
  }
}

/**
 * 获取工作项模板列表
 * GET /v1/workspaces/:id/templates
 */
export async function handleGetTemplates(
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
    const store = wsCtx.getProjectStore();
    const templates = store.getTemplates();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(templates));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'templates_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list templates',
      });
    }
  }
}

/**
 * 按模板创建工作项
 * POST /v1/workspaces/:id/projects/:projectId/items
 */
export async function handleCreateProjectWorkItem(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    if (!isSafeProjectId(projectId)) {
      sendBadRequest(res, '非法 projectId');
      return;
    }
    const body = await ctx.readRequestBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const { title, description, type } = data;

    if (typeof title !== 'string' || !title.trim()) {
      sendBadRequest(res, 'title is required');
      return;
    }
    if (description !== undefined && typeof description !== 'string') {
      sendBadRequest(res, 'description must be a string');
      return;
    }
    if (
      type !== undefined &&
      (typeof type !== 'string' ||
        !(WORKSPACE_WORK_ITEM_TYPES as readonly string[]).includes(type))
    ) {
      sendBadRequest(res, 'type must be a valid work item type');
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const item = store.createWorkItemFromTemplate(projectId, {
      title,
      description,
      type,
    });

    if (!item) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'project_item_create',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create project work item',
      });
    }
  }
}

/**
 * G-2/G（2026-10-11，Spec §5-D-1 G）：项目分解撞限的**响应映射**（纯函数，决策规则层便于单测）。
 *
 * 只处理**日预算撞限**这一种业务失败（其余错误保持既有流程不动 ⇒ 不回归）；响应体形状**复用**
 * 非流式 chat 的唯一映射 `mapChatErrorResponse`（429 + 真实码 + 上下文 + 放行入口）。
 *
 * @returns `null` ⇒ 非撞限（调用方继续既有流程）；否则为待写出的 `{status, body}`
 */
export function mapDecomposeBudgetDenial(response: {
  finishReason?: string;
  errorCode?: string;
  errorContext?: Record<string, unknown>;
}): { status: number; body: ChatErrorBody } | null {
  if (
    response.finishReason !== 'error' ||
    response.errorCode !== 'DAILY_BUDGET_EXCEEDED'
  ) {
    return null;
  }
  return mapChatErrorResponse(response);
}

/**
 * AI 项目分解
 * POST /v1/workspaces/:id/projects/:projectId/decompose
 *
 * 使用 LLM 分析项目需求，拆解为结构化任务树（ProjectNode[]）。
 */
export async function handleDecomposeProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _workspaceId: string,
  _projectId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const { requirements, model } = data;

    if (!requirements || typeof requirements !== 'string') {
      sendBadRequest(res, 'requirements (string) is required');
      return;
    }

    const coreAPI = getCoreAPI();
    // 跟随调用方显式传入的模型（前端手动选择）；未传入时交给 CoreAPI.resolveSmartModel
    // 自动决策（用户当前模型 / SmartRouter），不再硬编码 default 覆盖用户选择。
    const decomposeModel =
      typeof model === 'string' && model ? model : undefined;

    const response = await coreAPI.chat({
      content: [
        '你是一个项目管理专家。分析用户给出的项目需求，将其分解为结构化的任务树。',
        '',
        '输出格式要求：返回一个 JSON 对象，格式为 { "nodes": [...] }。',
        '每个 node 包含以下字段：',
        '- id: 唯一 ID（字符串，如 "task-1"）',
        '- type: "project" | "phase" | "story" | "task"',
        '- title: 任务标题（中文，简洁）',
        '- description: 任务描述（中文，50-100字）',
        '- priority: "P0" | "P1" | "P2" | "P3"',
        '- children: 子节点 ID 数组',
        '- dependsOn: 前置依赖节点 ID 数组',
        '- tags: 标签数组',
        '- estimatedEffort: 预估工时',
        '',
        '规则：',
        '1. 先拆成 2-4 个 phase，每个 phase 下拆 2-5 个 task。',
        '2. 节点 ID 格式：phase-1, task-1-1, task-1-2 等。',
        '3. 按优先级排列：P0 核心、P1 重要、P2 一般、P3 可选。',
        '4. 只返回 JSON，不要输出任何其他文字。',
        '',
        `请拆解以下项目需求：\n${requirements}`,
      ].join('\n'),
      stream: false,
      sessionId: `decompose-${_projectId}-${Date.now()}`,
      model: decomposeModel,
    });

    // G-2/G（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-D-1 G）：**撞限须给结构化可操作响应**。
    //
    // 闸门本身已由**非流式路径**（`sendMessageFlow`，T8）在 `coreAPI.chat` 内生效；此处缺的是**透出**：
    // 撞限时 `content` 为空 ⇒ 下方 JSON 解析失败 ⇒ 会误报「LLM 未返回有效 JSON」500（归因错误）。
    const decomposeDenial = mapDecomposeBudgetDenial(response);
    if (decomposeDenial) {
      logger.warning('项目分解被日预算闸门拦下', {
        projectId: _projectId,
        ...response.errorContext,
      });
      res.writeHead(decomposeDenial.status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(decomposeDenial.body));
      return;
    }

    // 提取 AI 回复中的 JSON（去除可能的 markdown 代码块包裹）
    const replyText = (response.content || '')
      .replace(/```(?:json)?\s*/gi, '')
      .replace(/```/g, '')
      .trim();
    const jsonMatch = replyText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'LLM 未返回有效 JSON',
        details: { reply: replyText.slice(0, 200) },
      });
      return;
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const rawNodes: Array<Record<string, unknown>> = parsed.nodes || [];

    // 补充节点默认值，确保与前端 ProjectNode 接口对齐
    const nodes = rawNodes.map((n) => ({
      id: n.id || `auto-${Date.now()}-${randomIdSuffix(6)}`,
      projectId: _projectId,
      type: n.type || 'task',
      title: String(n.title || '未命名任务'),
      description: String(n.description || ''),
      priority: n.priority || 'P2',
      status: 'planning',
      progress: 0,
      children: Array.isArray(n.children) ? n.children : [],
      dependsOn: Array.isArray(n.dependsOn) ? n.dependsOn : [],
      tags: Array.isArray(n.tags) ? n.tags : [],
      estimatedEffort: String(n.estimatedEffort || '1d'),
      assignee: '',
      startedAt: 0,
      completedAt: 0,
      createdAt: Date.now(),
    }));

    logger.info('项目分解完成', {
      projectId: _projectId,
      nodeCount: nodes.length,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { nodes } }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'project_decompose',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '项目分解失败',
        details: { detail: (err as Error).message },
      });
    }
  }
}

// ========== Tasks API（Phase B: TaskNode 统一模型） ==========
// C1（2026-09-30 D-115）：任务存储 / 类型位改经服务层端口（取用见文件头 `getTaskStore`）

/**
 * 列出任务
 * GET /v1/tasks?workspaceId=xxx&projectId=xxx&status=xxx
 */
export async function handleListTasks(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskStore = await getTaskStore();

    const url = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const workspaceId = url.searchParams.get('workspaceId');
    const projectId = url.searchParams.get('projectId');
    const status = url.searchParams.get('status');

    let tasks: TaskNodeDto[] = [];

    if (projectId) {
      tasks = await taskStore.listByProject(projectId);
      // 附带观察修复：原实现同时传 projectId + status 时 status 被忽略
      if (status) {
        tasks = tasks.filter((t) => t.status === status);
      }
    } else if (workspaceId && status) {
      tasks = await taskStore.listByStatus(
        workspaceId,
        status as TaskStatusDto
      );
    } else if (workspaceId) {
      tasks = await taskStore.listByWorkspace(workspaceId);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { tasks, total: tasks.length } }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'task_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '获取任务列表失败',
      });
    }
  }
}

/**
 * 获取单个任务
 * GET /v1/tasks/:taskId
 */
export async function handleGetTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskStore = await getTaskStore();

    const task = await taskStore.get(taskId);
    if (!task) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '任务不存在' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: task }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'task_get' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '获取任务失败',
      });
    }
  }
}

/**
 * 创建任务
 * POST /v1/tasks
 */
export async function handleCreateTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskStore = await getTaskStore();

    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body || '{}');

    if (!data.workspaceId || !data.title) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'workspaceId and title are required' },
        })
      );
      return;
    }

    // D-6 修复：status 白名单校验（创建入口，与 update 一致）
    if (
      data.status !== undefined &&
      !TASK_STATUS_WHITELIST.includes(data.status)
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '非法任务状态' } }));
      return;
    }

    // E-3 修复：tags/priority 类型校验（D-7 漏网——task 链路原实现透传，
    // 字符串 tags 经 toJsonArray 存成 `"\"bug\""`，读取 parseJsonArray 静默返回 []）
    if (data.tags !== undefined && !Array.isArray(data.tags)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tags 必须是数组' } }));
      return;
    }
    if (
      data.priority !== undefined &&
      (typeof data.priority !== 'number' ||
        data.priority < 0 ||
        data.priority > 3)
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'priority 必须是 0-3 的数字' } })
      );
      return;
    }

    const now = new Date().toISOString();
    const task: TaskNodeDto = {
      id: `task_${Date.now()}_${randomIdSuffix(6)}`,
      workspaceId: data.workspaceId,
      projectId: data.projectId,
      title: data.title,
      description: data.description || '',
      type: data.type || 'task',
      status: data.status || 'planning',
      priority: data.priority ?? 3,
      tags: data.tags || [],
      parentId: data.parentId,
      dependsOn: data.dependsOn || [],
      estimatedEffort: data.estimatedEffort,
      assignee: data.assignee,
      sessionId: data.sessionId,
      progress: data.progress ?? 0,
      createdAt: now,
      updatedAt: now,
    };

    await taskStore.save(task);

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: task }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'task_create' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '创建任务失败',
      });
    }
  }
}

/**
 * D-6 修复：任务状态白名单（与 workspace/types.ts 的 TaskStatus 一致）。
 * 原实现 handleUpdateTask 透传任意 status 字符串，运行时无校验 → 非法状态入库，
 * 前端 ProjectStatus 强转后 UI 分支处理不了。SQL CHECK 迁移成本高，handler 层先拦截。
 */
const TASK_STATUS_WHITELIST = [
  'planning',
  'pending',
  'active',
  'paused',
  'review',
  'completed',
  'archived',
  'failed',
  'cancelled',
] as const;

/**
 * 更新任务
 * PATCH /v1/tasks/:taskId
 */
export async function handleUpdateTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskStore = await getTaskStore();

    const body = await ctx.readRequestBody(req);
    const updates = JSON.parse(body || '{}') as Record<string, unknown>;

    // D-6 修复：status 白名单校验
    if (
      updates.status !== undefined &&
      !TASK_STATUS_WHITELIST.includes(
        updates.status as (typeof TASK_STATUS_WHITELIST)[number]
      )
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '非法任务状态' } }));
      return;
    }

    // E-3 修复：tags 数组校验（update 入口，与 create 对齐）
    if (updates.tags !== undefined && !Array.isArray(updates.tags)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tags 必须是数组' } }));
      return;
    }

    const updated = await taskStore.update(taskId, updates);
    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '任务不存在' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: updated }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'task_update' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '更新任务失败',
      });
    }
  }
}

/**
 * 删除任务
 * DELETE /v1/tasks/:taskId
 */
export async function handleDeleteTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskStore = await getTaskStore();

    const deleted = await taskStore.delete(taskId);
    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '任务不存在' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { deleted: true } }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'task_delete' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '删除任务失败',
      });
    }
  }
}

/**
 * 列出任务的子任务
 * GET /v1/tasks/:taskId/children
 */
export async function handleListTaskChildren(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskStore = await getTaskStore();

    const children = await taskStore.listChildren(taskId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ data: { tasks: children, total: children.length } })
    );
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'task_children' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '获取子任务失败',
      });
    }
  }
}
