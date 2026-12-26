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
import {
  sendError,
  sendApiError,
  readRequestBody,
  broadcastEvent,
} from './handler-utils';
// C1（2026-09-30 D-98，`tasks` 域 P1）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { KanbanTool, type KanbanPort } from '@openliri/tool-task';
import type { ToolResult } from '@openliri/infra/utils/toolContract';

// ========== Kanban Handlers ==========

/** 本地看板操作者在服务端的默认身份（认领/完成/释放/重开需调用者身份） */
const DEFAULT_BOARD_OPERATOR = 'local-board';

export type KanbanTaskAction = 'claim' | 'complete' | 'release' | 'reopen';

type KanbanToolContext = Parameters<KanbanTool['execute']>[1];

function operatorContext(input: Record<string, unknown>): KanbanToolContext {
  const ownerId =
    typeof input.ownerId === 'string' && input.ownerId.trim()
      ? input.ownerId.trim()
      : DEFAULT_BOARD_OPERATOR;
  const ownerName =
    typeof input.ownerName === 'string' && input.ownerName.trim()
      ? input.ownerName.trim()
      : ownerId;
  return {
    agentId: ownerId,
    agentType: ownerName,
    sessionId: ownerId,
  } as unknown as KanbanToolContext;
}

async function resolveKanbanTool(): Promise<KanbanTool> {
  const taskOps = await getCoreAPI().getTaskOpsPort();
  return new KanbanTool(taskOps as unknown as KanbanPort);
}

const KANBAN_ERROR_STATUS: Record<string, number> = {
  TEAM_TASK_NOT_FOUND: 404,
  TEAM_TASK_STALE_REVISION: 409,
  TEAM_TASK_BLOCKED: 409,
  TEAM_TASK_ALREADY_CLAIMED: 409,
  TEAM_TASK_INVALID_STATE: 409,
  TEAM_TASK_IDENTITY_REQUIRED: 403,
  TEAM_TASK_NOT_OWNER: 403,
  TEAM_TASK_DEPENDENCY_INVALID: 400,
  TEAM_TASK_INVALID_INPUT: 400,
  TEAM_TASK_INVALID_STATUS: 400,
};

function sendKanbanFailure(res: http.ServerResponse, result: ToolResult): void {
  const code =
    typeof result.metadata?.code === 'string'
      ? result.metadata.code
      : 'kanban_action_failed';
  const status =
    KANBAN_ERROR_STATUS[code] ??
    (result.failureKind === 'not_found' ? 404 : 400);
  sendApiError(res, {
    status,
    code: code.toLowerCase(),
    message: result.error ?? 'kanban action failed',
  });
}

async function readJsonBody(
  req: http.IncomingMessage
): Promise<Record<string, unknown>> {
  const raw = await readRequestBody(req);
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * 获取看板卡片列表（含派生状态 / ready / writeScopeWarnings）
 */
export async function handleKanbanList(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const tool = await resolveKanbanTool();
    const result = await tool.execute(
      { action: 'list' },
      {} as KanbanToolContext
    );
    if (!result.success) {
      sendKanbanFailure(res, result);
      return;
    }
    const cards = (result.data as { cards?: unknown[] } | undefined)?.cards;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(cards) ? cards : []));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 创建看板卡片
 */
export async function handleKanbanCreate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readJsonBody(req);
    const tool = await resolveKanbanTool();
    const result = await tool.execute(
      { ...body, action: 'create' },
      operatorContext(body)
    );
    if (!result.success) {
      sendKanbanFailure(res, result);
      return;
    }
    const card = (result.data as { card?: unknown } | undefined)?.card;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(card));
    broadcastEvent('kanban:created', { card });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 更新看板卡片
 */
export async function handleKanbanUpdate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cardId: string
): Promise<void> {
  try {
    const body = await readJsonBody(req);
    const tool = await resolveKanbanTool();
    const result = await tool.execute(
      { ...body, action: 'update', cardId },
      operatorContext(body)
    );
    if (!result.success) {
      sendKanbanFailure(res, result);
      return;
    }
    const card = (result.data as { card?: unknown } | undefined)?.card;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, card }));
    broadcastEvent('kanban:updated', { cardId });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 删除看板卡片（墓碑软删除）
 */
export async function handleKanbanDelete(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cardId: string
): Promise<void> {
  try {
    const tool = await resolveKanbanTool();
    const result = await tool.execute(
      { action: 'delete', cardId },
      operatorContext({})
    );
    if (!result.success) {
      sendKanbanFailure(res, result);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    broadcastEvent('kanban:deleted', { cardId });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 移动看板卡片到新列
 */
export async function handleKanbanMove(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cardId: string
): Promise<void> {
  try {
    const body = await readJsonBody(req);
    const columnId = body.columnId;
    if (typeof columnId !== 'string') {
      sendApiError(res, {
        status: 400,
        code: 'kanban_invalid_input',
        message: 'columnId is required',
      });
      return;
    }
    const tool = await resolveKanbanTool();
    const result = await tool.execute(
      { action: 'move', cardId, columnId },
      operatorContext(body)
    );
    if (!result.success) {
      sendKanbanFailure(res, result);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    broadcastEvent('kanban:moved', { cardId, columnId });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 团队任务板动作：claim / complete / release / reopen（复用 kanban 工具单点语义）
 */
export async function handleKanbanTaskAction(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cardId: string,
  action: KanbanTaskAction
): Promise<void> {
  try {
    const body = await readJsonBody(req);
    const expectedRevision =
      typeof body.expectedRevision === 'number'
        ? body.expectedRevision
        : undefined;
    const tool = await resolveKanbanTool();
    const result = await tool.execute(
      {
        action,
        cardId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
      operatorContext(body)
    );
    if (!result.success) {
      sendKanbanFailure(res, result);
      return;
    }
    const card = (result.data as { card?: unknown } | undefined)?.card;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, card }));
    broadcastEvent('kanban:updated', { cardId, action });
  } catch (err) {
    sendError(res, err);
  }
}
