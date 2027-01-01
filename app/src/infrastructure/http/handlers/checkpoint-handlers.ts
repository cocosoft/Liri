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

/**
 * Checkpoint HTTP handlers — Phase 4
 *
 * 暴露 Checkpoint 查询和恢复的 HTTP 端点。
 * 由 TAORLoop 的 FileCheckpointStorage 提供底层支持。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
// C1（2026-09-30 D-117，`query` 域静态面）：循环**类型位**改经服务层端口**最小结构镜像**
// （原具名导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import type { TaorLoopPort } from '@openliri/service/runtime/api/queryOpsPorts';
import type { HandlerCtx } from './handler-utils';
// 2026-12-12（P2）：错误响应改经唯一构造点（原 `sendJson(res, { error }, 4xx/5xx)` 直写
// 与结构化形态不一致，且 500 分支完全不进 ErrorTracker）。
import { sendApiError } from './handler-utils';
// 2026-10-01 D-201（chat 域取用面收敛）：原**静态**导入 app 层 `@modules/chat` 的
// `createChatManager()` ⇒ `infrastructure -> app` 倒挂。
//
// ⚠️ **本次同时修正一个实测缺陷**：`createChatManager()` = `new ChatManagerImpl()`
// （**每次新实例**），而 `ChatManager._chatSessions` 是**实例级** Map（`ChatManager.ts:406`）
// ⇒ 新实例的会话表恒为空 ⇒ `ResumeCoordinator.createCheckpoint()` 的
// `_getLocalSession()` 必然查不到 ⇒ `POST /v1/checkpoints` 与
// `POST /v1/sessions/:id/checkpoints/latest`（abortRecovery 链路）**必抛
// `AppError 'Session not found' (1004)`**；`rollbackToCheckpoint` 亦只落盘、
// 活跃会话不被真正恢复（走 `createSessionDelegate` 另建）。
// 改用**进程内共享**的 ChatManager（同层 `chat-handlers.ts` 早已如此：SSE 分发链用
// `getCoreAPI().chatManager?.abortSessionStream()`）⇒ 检查点真作用于活跃会话。
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { rejectIfSessionUnavailable } from './session-handlers-utils';

/** 活跃的 TAORLoop 实例注册表（由 ChatManager 和 PDCA 注册） */
const activeLoops = new Map<string, TaorLoopPort>();

/**
 * I1（最终整支评审）：注册表**上限**（超出按最旧淘汰）。
 *
 * 动机：`registerTAORLoop` 对每个 sessionId 注册一次，而注销（`unregisterTAORLoop`）修复前
 * **全仓零调用** ⇒ 进程级 Map 无界增长（内存泄漏 + 僵尸 TAORLoop），且**不受**功能开关门控
 * （默认路径就发生）。会话拆除/`cleanup()` 已补注销（见 `ChatManager`）；本上限为**兜底** ——
 * 保证任何遗漏路径下注册表仍有界。200 ≈ 同进程"活跃会话"的合理量级（超出者多半已非活跃）。
 */
export const MAX_TAOR_LOOP_REGISTRY = 200;

/**
 * 注册 TAORLoop 实例
 */
export function registerTAORLoop(sessionId: string, loop: TaorLoopPort): void {
  // I1：插入前若达上限且是**新键**，淘汰最旧一条（`Map` 保插入序 ⇒ 首个 key 即最旧）。
  // 同键重注册（如 multiplier>1 的同会话实例）不淘汰，避免误逐他人。
  if (
    !activeLoops.has(sessionId) &&
    activeLoops.size >= MAX_TAOR_LOOP_REGISTRY
  ) {
    const oldest = activeLoops.keys().next().value;
    if (oldest !== undefined) activeLoops.delete(oldest);
  }
  activeLoops.set(sessionId, loop);
}

/**
 * 注销 TAORLoop 实例
 */
export function unregisterTAORLoop(sessionId: string): void {
  activeLoops.delete(sessionId);
}

/** 按 checkpointId 解析归属会话并校验当前 principal 可访问；不可访问回 404 */
async function rejectCheckpointIfForeign(
  chatManager: {
    listCheckpoints?: (sessionId: string) => Promise<unknown[]>;
    getCheckpoint?: (id: string) => Promise<unknown>;
  },
  cpId: string,
  res: ServerResponse
): Promise<void> {
  let checkpoint: unknown = undefined;
  try {
    const cp = await chatManager.getCheckpoint?.(cpId);
    if (cp) checkpoint = cp;
  } catch {
    // @ignore-catch — 查询失败按未命中处理，由底层操作 fail-closed
  }
  if (!checkpoint) {
    try {
      const all = (await chatManager.listCheckpoints?.('')) ?? [];
      checkpoint = all.find(
        (item) =>
          typeof item === 'object' &&
          item !== null &&
          (item as { id?: unknown }).id === cpId
      );
    } catch {
      // @ignore-catch — 同上
    }
  }
  const sid = (checkpoint as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof sid === 'string' && sid) {
    await rejectIfSessionUnavailable(getCoreAPI(), sid, res);
  }
}

/** JSON 响应辅助 */
function sendJson(res: ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/** 解析 URL 路径参数 */
function parsePathParams(
  url: string,
  pattern: string
): Record<string, string> | null {
  // P3 修复：先剥离 query string（/v1/checkpoints?x=1 → /v1/checkpoints），
  // 原实现把带 ? 的尾段当作路径参数导致 400
  const path = url.split('?')[0];
  const urlParts = path.split('/').filter(Boolean);
  const patternParts = pattern.split('/').filter(Boolean);
  if (urlParts.length !== patternParts.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(':')) {
      params[patternParts[i].slice(1)] = urlParts[i];
    } else if (urlParts[i] !== patternParts[i]) {
      return null;
    }
  }
  return params;
}

/**
 * GET /v1/sessions/:id/checkpoints
 * 获取会话的所有检查点
 */
export async function handleListCheckpoints(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const params = parsePathParams(req.url ?? '', 'v1/sessions/:id/checkpoints');
  if (!params) {
    sendApiError(res, {
      status: 400,
      code: 'invalid_path',
      message: 'Invalid path',
    });
    return;
  }

  try {
    if (await rejectIfSessionUnavailable(getCoreAPI(), params.id, res)) {
      return;
    }
    const loop = activeLoops.get(params.id);
    if (!loop) {
      sendJson(res, { checkpoints: [] });
      return;
    }

    const checkpoints = await loop.getCheckpointsForSession();
    sendJson(res, { checkpoints: checkpoints ?? [] });
  } catch (e) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(e),
      cause: e,
    });
  }
}

/**
 * POST /v1/sessions/:id/checkpoints/:checkpointId/resume
 * 从检查点恢复
 */
export async function handleResumeCheckpoint(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const params = parsePathParams(
    req.url ?? '',
    'v1/sessions/:id/checkpoints/:checkpointId/resume'
  );
  if (!params) {
    sendApiError(res, {
      status: 400,
      code: 'invalid_path',
      message: 'Invalid path',
    });
    return;
  }

  try {
    if (await rejectIfSessionUnavailable(getCoreAPI(), params.id, res)) {
      return;
    }
    const loop = activeLoops.get(params.id);
    if (!loop) {
      sendApiError(res, {
        status: 404,
        code: 'session_not_found',
        message: 'Session not found',
      });
      return;
    }

    const success = await loop.resumeFromCheckpoint(params.checkpointId);
    sendJson(res, { resumed: success, checkpointId: params.checkpointId });
  } catch (e) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(e),
      cause: e,
    });
  }
}

// ─── PDCA Checkpoint 端点（Phase 4）────────────────────

/**
 * GET /v1/pdca/:taskId/checkpoints
 * 获取 PDCA 任务的所有检查点
 */
export async function handlePdcaListCheckpoints(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const params = parsePathParams(req.url ?? '', 'v1/pdca/:taskId/checkpoints');
  if (!params) {
    sendApiError(res, {
      status: 400,
      code: 'invalid_path',
      message: 'Invalid path',
    });
    return;
  }

  try {
    if (await rejectIfSessionUnavailable(getCoreAPI(), params.taskId, res)) {
      return;
    }
    const loop = activeLoops.get(params.taskId);
    if (!loop) {
      sendJson(res, { checkpoints: [] });
      return;
    }

    const checkpoints = await loop.getCheckpointsForSession();
    sendJson(res, { checkpoints: checkpoints ?? [] });
  } catch (e) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(e),
      cause: e,
    });
  }
}

/**
 * POST /v1/pdca/:taskId/checkpoints/:checkpointId/resume
 * 从检查点恢复 PDCA 任务
 */
export async function handlePdcaResumeCheckpoint(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const params = parsePathParams(
    req.url ?? '',
    'v1/pdca/:taskId/checkpoints/:checkpointId/resume'
  );
  if (!params) {
    sendApiError(res, {
      status: 400,
      code: 'invalid_path',
      message: 'Invalid path',
    });
    return;
  }

  try {
    if (await rejectIfSessionUnavailable(getCoreAPI(), params.taskId, res)) {
      return;
    }
    const loop = activeLoops.get(params.taskId);
    if (!loop) {
      sendApiError(res, {
        status: 404,
        code: 'task_not_found',
        message: 'PDCA task not found',
      });
      return;
    }

    const success = await loop.resumeFromCheckpoint(params.checkpointId);
    sendJson(res, { resumed: success, checkpointId: params.checkpointId });
  } catch (e) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(e),
      cause: e,
    });
  }
}

// ─── ChatManager Checkpoint 端点（从 LocalHTTPService.ts 迁移）─────

/**
 * 创建检查点 POST /v1/checkpoints
 * { sessionId, label }
 */
export async function handleCreateCheckpoint(
  ctx: HandlerCtx,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { sessionId, label } = JSON.parse(body);
    if (await rejectIfSessionUnavailable(getCoreAPI(), sessionId, res)) {
      return;
    }
    const chatManager = getCoreAPI().getChatManager();
    const cpId = await chatManager.createCheckpoint(sessionId, label);
    sendJson(res, { id: cpId, sessionId, label });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 获取检查点详情 GET /v1/checkpoints/:id
 */
export async function handleGetCheckpoint(
  ctx: HandlerCtx,
  req: IncomingMessage,
  res: ServerResponse,
  cpId: string
): Promise<void> {
  try {
    const chatManager = getCoreAPI().getChatManager();
    const allCheckpoints = await chatManager.listCheckpoints('');
    let checkpoint: unknown = allCheckpoints.find((cp) => cp.id === cpId);
    if (!checkpoint) {
      const cp = await (
        chatManager as unknown as {
          getCheckpoint?: (id: string) => Promise<unknown>;
        }
      ).getCheckpoint?.(cpId);
      if (cp) checkpoint = cp;
    }
    if (!checkpoint) {
      sendApiError(res, {
        status: 404,
        code: 'checkpoint_not_found',
        message: 'Checkpoint not found',
      });
      return;
    }
    const cpSessionId = (checkpoint as { sessionId?: unknown }).sessionId;
    if (
      typeof cpSessionId === 'string' &&
      cpSessionId &&
      (await rejectIfSessionUnavailable(getCoreAPI(), cpSessionId, res))
    ) {
      return;
    }
    sendJson(res, checkpoint);
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 回滚到检查点 POST /v1/checkpoints/:id/rollback
 */
export async function handleRollbackCheckpoint(
  ctx: HandlerCtx,
  req: IncomingMessage,
  res: ServerResponse,
  cpId: string
): Promise<void> {
  try {
    const chatManager = getCoreAPI().getChatManager();
    await rejectCheckpointIfForeign(chatManager, cpId, res);
    if (res.headersSent) return;
    await chatManager.rollbackToCheckpoint(cpId);
    sendJson(res, { success: true, checkpointId: cpId });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 删除检查点 DELETE /v1/checkpoints/:id
 */
export async function handleDeleteCheckpoint(
  ctx: HandlerCtx,
  req: IncomingMessage,
  res: ServerResponse,
  cpId: string
): Promise<void> {
  try {
    const chatManager = getCoreAPI().getChatManager();
    await rejectCheckpointIfForeign(chatManager, cpId, res);
    if (res.headersSent) return;
    await chatManager.deleteCheckpoint(cpId);
    sendJson(res, { success: true, checkpointId: cpId });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 保存最新检查点 POST /v1/sessions/:id/checkpoints/latest
 * P1 修复：前端 stopMessage 中止任务时调用，保存带 abortRecovery 标记的检查点。
 * 此前仅 GET 路由存在，POST 直接 404，abortRecovery 链路第一节即断。
 * Body: { label?, autoCreated?, metadata? }
 */
export async function handleSaveLatestCheckpoint(
  ctx: HandlerCtx,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    if (await rejectIfSessionUnavailable(getCoreAPI(), sessionId, res)) {
      return;
    }
    const body = await ctx.readRequestBody(req);
    const parsed = JSON.parse(body) as {
      label?: string;
      autoCreated?: boolean;
      metadata?: Record<string, unknown>;
    };
    const chatManager = getCoreAPI().getChatManager();
    const cpId = await chatManager.createCheckpoint(
      sessionId,
      parsed.label ?? `abort_${Date.now()}`,
      parsed.metadata
    );
    sendJson(res, { success: true, checkpointId: cpId, sessionId });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 删除最新 abortRecovery 检查点 DELETE /v1/sessions/:id/checkpoints/latest
 * P1 修复：前端 dismissRecovery 放弃恢复时调用，清理 abortRecovery 标记。
 * 此前无 DELETE 路由，请求 404，放弃恢复后标记残留导致每次进会话都弹恢复提示。
 */
export async function handleDeleteLatestCheckpoint(
  ctx: HandlerCtx,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    if (await rejectIfSessionUnavailable(getCoreAPI(), sessionId, res)) {
      return;
    }
    const chatManager = getCoreAPI().getChatManager();
    const latest = await chatManager.getLatestCheckpoint(sessionId);
    if (latest) {
      const meta = latest.metadata as unknown as Record<string, unknown>;
      if (meta?.abortRecovery) {
        await chatManager.deleteCheckpoint(latest.id);
      }
    }
    sendJson(res, { success: true, sessionId });
  } catch (err) {
    ctx.sendError(res, err);
  }
}
