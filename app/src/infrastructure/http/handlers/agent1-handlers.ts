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
import type { AgentTaskParams } from '@modules/runtime/api/CoreAPI';
import { handleError } from '@openliri/infra/error';
import { agentTaskProgressPercent } from '@modules/runtime/api/AgentTaskProgress';

// ========== Agent1 Handlers ==========

export interface ParsedAgentTaskExecuteRequest {
  description: string;
  prompt: string;
  subagentType?: string;
  model?: string;
  runInBackground: boolean;
  priority?: AgentTaskParams['priority'];
  metadata?: Record<string, unknown>;
}

export type ParseAgentTaskExecuteResult =
  | { ok: true; value: ParsedAgentTaskExecuteRequest }
  | { ok: false; error: string };

function readOptionalStringField(
  input: Record<string, unknown>,
  key: string
): { ok: true; value?: string } | { ok: false; error: string } {
  const raw = input[key];
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'string') {
    return { ok: false, error: `字段 ${key} 必须是字符串` };
  }
  const trimmed = raw.trim();
  return { ok: true, ...(trimmed ? { value: trimmed } : {}) };
}

/**
 * 解析并校验 Agent 任务执行请求（issue #135）。
 *
 * - 页面只提交 `name` 时，`description` 与 `prompt` 都回退为任务名；
 * - `subagentType` 兼容旧字段 `type`；
 * - 所有可选字段做显式类型校验，非法请求直接 400。
 */
export function parseAgentTaskExecuteRequest(
  raw: unknown
): ParseAgentTaskExecuteResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }
  const input = raw as Record<string, unknown>;

  const stringFields = [
    'name',
    'description',
    'prompt',
    'subagentType',
    'type',
    'model',
  ] as const;
  const parsedStrings: Partial<Record<(typeof stringFields)[number], string>> =
    {};
  for (const key of stringFields) {
    const parsed = readOptionalStringField(input, key);
    if (!parsed.ok) return parsed;
    if (parsed.value) parsedStrings[key] = parsed.value;
  }

  let priority: AgentTaskParams['priority'];
  if (input.priority !== undefined) {
    if (
      input.priority !== 'high' &&
      input.priority !== 'medium' &&
      input.priority !== 'low'
    ) {
      return { ok: false, error: '字段 priority 仅支持 high / medium / low' };
    }
    priority = input.priority;
  }

  let runInBackground = false;
  if (input.runInBackground !== undefined) {
    if (typeof input.runInBackground !== 'boolean') {
      return { ok: false, error: '字段 runInBackground 必须是布尔值' };
    }
    runInBackground = input.runInBackground;
  }

  let metadata: Record<string, unknown> | undefined;
  if (input.metadata !== undefined) {
    if (
      !input.metadata ||
      typeof input.metadata !== 'object' ||
      Array.isArray(input.metadata)
    ) {
      return { ok: false, error: '字段 metadata 必须是对象' };
    }
    metadata = input.metadata as Record<string, unknown>;
  }

  // issue #2520：显式 description 优先，name 仅在缺省时回退
  const description =
    parsedStrings.description || parsedStrings.name || parsedStrings.prompt;
  const prompt =
    parsedStrings.prompt || parsedStrings.description || parsedStrings.name;
  if (!description || !prompt) {
    return {
      ok: false,
      error: '缺少任务描述：请至少提供 name / description / prompt 之一',
    };
  }

  const subagentType = parsedStrings.subagentType || parsedStrings.type;
  return {
    ok: true,
    value: {
      description,
      prompt,
      ...(subagentType ? { subagentType } : {}),
      ...(parsedStrings.model ? { model: parsedStrings.model } : {}),
      runInBackground,
      ...(priority ? { priority } : {}),
      ...(metadata ? { metadata } : {}),
    },
  };
}

/**
 * 是否为 Agent 任务状态（列表与所有单条接口共用，issue #232）。
 * `metadata.agentTask` 是执行侧写入的标记；`local_agent` 兼容既有后台代理任务。
 */
export function isAgentTaskState(state: {
  type?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}): boolean {
  return state.metadata?.agentTask === true || state.type === 'local_agent';
}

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
  const result =
    state.status === 'completed' &&
    typeof state.metadata?.result === 'string' &&
    state.metadata.result.trim()
      ? state.metadata.result
      : undefined;
  return {
    id: state.id,
    name: state.description || state.id,
    status: state.status,
    priority: (state.metadata?.priority as string) || 'medium',
    // issue #2521：与进度接口共用同一状态→progress 单一事实源
    progress: agentTaskProgressPercent(state.status),
    result,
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
      // 过滤判定统一收口到 isAgentTaskState，单条接口复用同一口径。
      .filter(isAgentTaskState)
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
    let raw: unknown = {};
    if (body) {
      try {
        raw = JSON.parse(body);
      } catch {
        sendApiError(res, {
          status: 400,
          code: 'bad_request',
          message: '请求体不是合法 JSON',
        });
        return;
      }
    }
    const parsed = parseAgentTaskExecuteRequest(raw);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: parsed.error,
      });
      return;
    }

    const coreAPI = getCoreAPI();
    const result = await coreAPI.executeAgentTask(parsed.value);
    const taskOps = await coreAPI.getTaskOpsPort();
    const state = await taskOps.getTaskState(result.agentId);
    if (!state) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Agent 任务已执行但未找到持久化状态',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mapAgentTaskState(state)));
    ctx.broadcastEvent('agent:task', { taskId: result.agentId });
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
    if (!progress) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Agent task not found',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(progress));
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
