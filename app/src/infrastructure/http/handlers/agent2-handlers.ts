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
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import { isAgentTaskState, mapAgentTaskState } from './agent1-handlers';

const ACTIVE_AGENT_TASK_STATUSES = new Set<string>([
  TaskStatus.PENDING,
  TaskStatus.RUNNING,
  TaskStatus.BLOCKED,
]);

// ========== Agent2 Handlers ==========

export async function handleCancelAgentTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const taskOps = await coreAPI.getTaskOpsPort();
    const state = await taskOps.getTaskState(taskId);
    if (!state || !isAgentTaskState(state)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    const cancelled = await coreAPI.cancelAgentTask(taskId);
    if (cancelled) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, taskId }));
      return;
    }
    sendApiError(res, {
      status: 409,
      code: 'conflict',
      message: 'Task is not cancellable',
    });
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleUpdateAgentTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let params: Record<string, unknown> = {};
    if (body) {
      try {
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendApiError(res, {
            status: 400,
            code: 'bad_request',
            message: '请求体必须是 JSON 对象',
          });
          return;
        }
        params = parsed as Record<string, unknown>;
      } catch {
        sendApiError(res, {
          status: 400,
          code: 'bad_request',
          message: '请求体不是合法 JSON',
        });
        return;
      }
    }
    const patch: { description?: string; metadata?: Record<string, unknown> } =
      {};
    if (typeof params.description === 'string') {
      patch.description = params.description;
    } else if (typeof params.name === 'string') {
      patch.description = params.name;
    }
    if (params.metadata && typeof params.metadata === 'object') {
      patch.metadata = params.metadata as Record<string, unknown>;
    }
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const existing = await taskOps.getTaskState(taskId);
    if (!existing || !isAgentTaskState(existing)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    const updated = await taskOps.updateAgentTask?.(taskId, patch);
    if (!updated) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mapAgentTaskState(updated)));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleDeleteAgentTask(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const existing = await taskOps.getTaskState(taskId);
    if (!existing || !isAgentTaskState(existing)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    if (ACTIVE_AGENT_TASK_STATUSES.has(existing.status)) {
      sendApiError(res, {
        status: 409,
        code: 'conflict',
        message: '运行中的 Agent 任务不可删除，请先取消或等待任务结束',
      });
      return;
    }
    const deleted = await taskOps.deleteAgentTask?.(taskId);
    if (!deleted) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, taskId }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleGetAgentTaskState(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const state = await taskOps.getTaskState(taskId);
    if (!state || !isAgentTaskState(state)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleGetAgentTaskAudit(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const state = await taskOps.getTaskState(taskId);
    if (!state || !isAgentTaskState(state)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    const logs = await taskOps.queryTaskAuditLogs(taskId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(logs));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleGetAgentTaskLogs(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const state = await taskOps.getTaskState(taskId);
    if (!state || !isAgentTaskState(state)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }

    const header = `Task: ${state.description || taskId} | Status: ${state.status} | Type: ${state.type}`;
    const detailLines: string[] = [];
    if (state.outputFile) {
      const fs = await import('fs');
      if (fs.existsSync(state.outputFile)) {
        const content = fs.readFileSync(state.outputFile, 'utf-8');
        detailLines.push(...content.split('\n').filter(Boolean));
      }
    }
    const result = state.metadata?.result;
    if (typeof result === 'string' && result.trim()) {
      detailLines.push(...result.split('\n').filter(Boolean));
    }
    if (state.error) {
      detailLines.push(`Error: ${state.error}`);
    }

    const logs = [header, ...detailLines.slice(-100)];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(logs));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleGetAgentTaskOutput(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const fs = await import('fs');
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const state = await taskOps.getTaskState(taskId);
    if (!state || !isAgentTaskState(state)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }

    let output = '';
    if (state.outputFile && fs.existsSync(state.outputFile)) {
      output = fs.readFileSync(state.outputFile, 'utf-8');
    }
    if (!output) {
      const result = state.metadata?.result;
      if (typeof result === 'string') {
        output = result;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(output));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleRecoverAgentTask(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const state = await taskOps.getTaskState(taskId);
    if (!state || !isAgentTaskState(state)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found',
      });
      return;
    }
    const recovered = await taskOps.recoverLostTask(taskId);
    if (!recovered) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Task not found or not in LOST state',
      });
      return;
    }
    // #2565：LOST → PENDING 只是前置状态；必须按原 taskId 重新入队执行，
    // 否则接口返回 success 但任务永久停在 pending（旧实现只改状态）。
    const meta = (state.metadata ?? {}) as Record<string, unknown>;
    const prompt = typeof meta['prompt'] === 'string' ? meta['prompt'] : '';
    if (!prompt) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          taskId,
          redispatched: false,
          reason:
            'missing_prompt: 该任务创建时未持久化 prompt，已重置为 PENDING，请重新发起',
        })
      );
      return;
    }
    const dispatchMeta: Record<string, unknown> = { ...meta };
    delete dispatchMeta['prompt'];
    const priority =
      meta['priority'] === 'high' ||
      meta['priority'] === 'medium' ||
      meta['priority'] === 'low'
        ? meta['priority']
        : undefined;
    let redispatched = false;
    let dispatchError: string | undefined;
    try {
      await getCoreAPI().executeAgentTask({
        description: state.description || 'Agent 任务',
        prompt,
        ...(typeof meta['subagentType'] === 'string'
          ? { subagentType: meta['subagentType'] }
          : {}),
        ...(typeof meta['model'] === 'string' ? { model: meta['model'] } : {}),
        ...(priority ? { priority } : {}),
        runInBackground: true,
        taskId,
        metadata: dispatchMeta,
      });
      redispatched = true;
    } catch (err) {
      dispatchError = err instanceof Error ? err.message : String(err);
      await handleError(err, {
        module: 'infra:http',
        action: 'recover_dispatch_agent_task',
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        taskId,
        redispatched,
        ...(dispatchError
          ? { reason: 'dispatch_failed', error: dispatchError }
          : {}),
      })
    );
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:agent2-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleAgentTaskChat(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _taskId: string
): Promise<void> {
  sendApiError(res, {
    status: 501,
    code: 'not_implemented',
    message: 'Agent 任务对话尚未实现',
  });
}
