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
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import type {
  TaskNodeDto,
  TaskStatusDto,
} from '@openliri/service/runtime/api/workspaceOpsPorts';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { getTaskStore } from './workspacesManagementHandlers';
export {
  handleListWorkspaces,
  handleDeleteWorkspace,
  handleListWorkspaceSessions,
  handleCreateWorkspaceSession,
  handleListWorkItems,
  handleCreateWorkItem,
  handleUpdateWorkItem,
  handleDeleteWorkItem,
  resolveWorkspacePath,
  handleDetectLiriDir,
  handleInitLiriDir,
} from './workspacesManagementHandlers';
export {
  handleGetWorkspaceConfig,
  handleUpdateWorkspaceConfig,
  handleGetWorkspaceRules,
  handleUpdateWorkspaceRules,
  handleListChangeSets,
  handleCreateChangeSet,
  handleGetChangeSet,
  handleAddFileChange,
  handleUpdateChangeSet,
  handleGetChangeSetSummary,
} from './workspacesConfigHandlers';
export {
  handleListProjects,
  handleCreateProject,
  handleGetProject,
  handleUpdateProject,
  handleDeleteProject,
  handleGetProjectBoard,
  handleGetProjectRules,
  handleUpdateProjectRules,
  handleGetTemplates,
  handleCreateProjectWorkItem,
  mapDecomposeBudgetDenial,
  handleDecomposeProject,
} from './workspacesProjectHandlers';

/** C1（D-115）：工作空间上下文（配置 + 各 Store，**同一实例**耦合）经端口取用 */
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
