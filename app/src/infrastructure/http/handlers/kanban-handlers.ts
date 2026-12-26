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
import { sendError, readRequestBody, broadcastEvent } from './handler-utils';
// C1（2026-09-30 D-98，`tasks` 域 P1）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

// ========== Kanban Handlers ==========

/**
 * 获取看板卡片列表
 */
export async function handleKanbanList(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const cards = await taskOps.listKanbanCards();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(cards));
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
    const body = await readRequestBody(req);
    const {
      title,
      description,
      columnId,
      assignee,
      priority,
      tags,
      blockedBy,
      writeScopes,
      teamId,
    } = JSON.parse(body);
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const card = {
      id: `kb_${Date.now().toString(36)}`,
      title,
      description,
      columnId: columnId || 'todo',
      assignee,
      priority: priority || 'medium',
      tags: tags || [],
      sortOrder: Date.now(),
      ...(Array.isArray(blockedBy) ? { blockedBy } : {}),
      ...(Array.isArray(writeScopes) ? { writeScopes } : {}),
      ...(typeof teamId === 'string' && teamId.trim()
        ? { teamId: teamId.trim() }
        : {}),
    };
    await taskOps.saveKanbanCard(card);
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
    const body = await readRequestBody(req);
    const {
      title,
      description,
      assignee,
      priority,
      tags,
      blockedBy,
      writeScopes,
      teamId,
    } = JSON.parse(body);
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const all = (await taskOps.listKanbanCards({
      includeDeleted: true,
    })) as Array<Record<string, unknown>>;
    const existing = Array.isArray(all)
      ? all.find((card) => card.id === cardId)
      : undefined;
    await taskOps.saveKanbanCard({
      id: cardId,
      title:
        title || (typeof existing?.title === 'string' ? existing.title : ''),
      description,
      assignee,
      priority,
      tags,
      ...(Array.isArray(blockedBy) ? { blockedBy } : {}),
      ...(Array.isArray(writeScopes) ? { writeScopes } : {}),
      ...(typeof teamId === 'string' && teamId.trim()
        ? { teamId: teamId.trim() }
        : {}),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    broadcastEvent('kanban:updated', { cardId });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 删除看板卡片
 */
export async function handleKanbanDelete(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cardId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    await taskOps.deleteKanbanCard(cardId);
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
    const body = await readRequestBody(req);
    const { columnId, sortOrder } = JSON.parse(body);
    const taskOps = await getCoreAPI().getTaskOpsPort();
    await taskOps.moveKanbanCard(cardId, columnId, sortOrder ?? Date.now());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    broadcastEvent('kanban:moved', { cardId, columnId });
  } catch (err) {
    sendError(res, err);
  }
}
