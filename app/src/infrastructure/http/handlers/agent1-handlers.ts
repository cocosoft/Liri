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

// ========== Agent1 Handlers ==========

/** 任务状态 → 前端 AgentTask 形状（列表/更新共用，避免两处漂移） */
export function mapAgentTaskState(state: {
  id: string;
  status: string;
  description?: string | undefined;
  type?: string | undefined;
  startTime?: number | undefined;
  tokenCount?: number | undefined;
  outputFile?: string | undefined;
  error?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  return {
    id: state.id,
    name: state.description || state.id,
    status: state.status,
    priority: (state.metadata?.priority as string) || 'medium',
    progress:
      state.status === 'completed' ? 100 : state.status === 'running' ? 50 : 0,
    result:
      state.status === 'completed'
        ? state.outputFile ||
          (typeof state.metadata?.result === 'string'
            ? state.metadata.result
            : undefined)
        : undefined,
    error: state.error,
    created_at: state.startTime,
    type: state.type,
    tokenUsed: state.tokenCount,
    description: state.description,
    metadata: state.metadata,
  };
}

export async function handleListAgentTasks(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const taskStates = await taskOps.listTaskStates();

    const tasks = taskStates
      // 2026-12-03（Agent 治理 P0-2）：本页只展示 Agent 任务，不混入项目任务。
      // `metadata.agentTask` 是执行侧写入的标记；`local_agent` 兼容既有后台代理任务。
      .filter(
        (state) =>
          state.metadata?.agentTask === true || state.type === 'local_agent'
      )
      .map(mapAgentTaskState);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(tasks));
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
          module: 'infrastructure:http:handlers:agent1-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理执行 Agent 任务请求
 */
export async function handleExecuteAgentTask(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const params = JSON.parse(body);
    const coreAPI = getCoreAPI();
    const result = await coreAPI.executeAgentTask({
      description: params.name || params.description || '',
      prompt: params.prompt,
      subagentType: params.type,
      model: params.model,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    ctx.broadcastEvent('agent:task', { taskId: result?.agentId });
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
          module: 'infrastructure:http:handlers:agent1-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理获取 Agent 进度请求
 */
export async function handleGetAgentProgress(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const progress = await coreAPI.getAgentProgress(agentId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        progress || { agentId, state: 'unknown', progress: 0, message: '' }
      )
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
          module: 'infrastructure:http:handlers:agent1-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}
