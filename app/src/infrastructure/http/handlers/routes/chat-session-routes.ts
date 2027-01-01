import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import {
  sendNotFound,
  updateWorkspaceSessionLedger,
} from '../session-handlers-utils';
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
 * chat-session-routes.ts — dispatchChatSessionRoutes
 *
 * 由 route-table.ts 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 * 保持与拆分前完全一致的匹配顺序与 handler 调用。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import { readRequestBody, sendApiError, sendError } from '../handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { sendJsonPayload } from '../jsonResponse';
import { handleEvents } from '../../LocalHTTPServiceSSE';
import { ensureSessionControlInitialized } from '../sessionControl';
import {
  handleAttachStream,
  handleChatCompletions,
  handleLatestCheckpoint,
  handleQuestionAnswer,
  handleResumeChat,
  handleSessionStreamingStatus,
  handleStopSessionStream,
} from '../chat-handlers';
import {
  handleAddSessionMessage,
  handleBatchDeleteSessions,
  handleCompactSession,
  handleCreateSession,
  handleGenerateTitle,
  handleGetCurrentSession,
  handleGetSession,
  handleGetSessionMessages,
  handleGetSessionRoundSummaries,
  handleGetSessionTimeline,
  handleListSessions,
  handlePruneSession,
  handleRenameSession,
  handleSearchMessagesFTS,
  handleSwitchSession,
  handleUpdateMessageBlocks,
  handleRecoverStaleSession,
  handleUpdateSessionMeta,
} from '../session-handlers';
import {
  handleDeleteMessage,
  handleTruncateMessages,
} from '../message-handlers';
import { WORKSPACE_FILE_HANDLERS } from '../session-workspace-files-handler';
import { handleSteerSession } from '../steer-handlers';
import {
  handleDeleteLatestCheckpoint,
  handleSaveLatestCheckpoint,
} from '../checkpoint-handlers';
import { handleContinueSession } from '../session-continue-handler';
import {
  dispatchSessionObservabilityRoutes,
  requireSessionId,
} from './session-observability-routes';

/**
 * SSE Event Bus 路由（`/v1/events`）。
 * @returns true = 已处理；false = 不匹配或方法不受支持（由上层继续匹配，与原内联块逐字等价）
 */
async function dispatchEventsRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  if (url !== '/v1/events') return false;
  if (req.method === 'GET') {
    ensureSessionControlInitialized();
    await handleEvents(req, res);
    return true;
  }
  // HEAD 用于心跳保活，返回 200 即可
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end();
    return true;
  }
  return false;
}

/**
 * Session 基础 CRUD 路由（列表 / 创建 / 当前会话）。
 *
 * 2026-11-12：从 `dispatchChatSessionRoutes` **纯搬运**提炼（行为逐字不变）——
 * 该分发器圈复杂度 101（≥100 属"重尾离群"，复杂度棘轮只允许减少）。
 */
async function dispatchSessionBasicRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (method === 'GET' && url === '/v1/sessions') {
    await handleListSessions(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/sessions') {
    await handleCreateSession(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/sessions/current') {
    await handleGetCurrentSession(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/sessions/trash') {
    await handleListSessionTrash(req, res);
    return true;
  }
  return false;
}

/**
 * Chat 完成端点段（P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchSessionChatRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Chat ----
  if (method === 'POST' && url === '/v1/chat/completions') {
    await handleChatCompletions(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/chat/question-answer') {
    await handleQuestionAnswer(handlerCtx, req, res);
    return true;
  }
  return false;
}

/**
 * 会话消息段（恢复标记 / 全文搜索 / 时间线 / 消息增删与截断 / 流式状态）
 * （P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchSessionMessageRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // 2026-12-26（Phase 35）：从回收站恢复软删除会话（须在带 :id 的通用 POST 前）
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/restore$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/restore$/, res);
    if (sid === null) return true;
    await handleRestoreSessionTrash(req, res, sid, handlerCtx);
    return true;
  }
  // 2026-11-11：立即复位启动期崩溃恢复标记（failed_stale ⇒ ERROR）
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/recover-stale$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/recover-stale$/,
      res
    );
    if (sid === null) return true;
    await handleRecoverStaleSession(handlerCtx, req, res, sid);
    return true;
  }
  // 全文搜索历史消息（须在通用 /v1/sessions/:id/messages 之前匹配）
  if (method === 'GET' && url === '/v1/sessions/messages/search') {
    await handleSearchMessagesFTS(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/timeline$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/timeline$/, res);
    if (sid === null) return true;
    await handleGetSessionTimeline(req, res, sid);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/messages$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/messages$/, res);
    if (sid === null) return true;
    await handleGetSessionMessages(handlerCtx, req, res, sid);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/(.+)\/messages\/(.+)\/blocks$/)
  ) {
    const match = url.match(/^\/v1\/sessions\/(.+)\/messages\/(.+)\/blocks$/);
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/messages\/(.+)\/blocks$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionMessageBlocks(handlerCtx, req, res, sid, match![2]);
    return true;
  }
  // B2（2026-10-30）：按轮摘要（绝对轮号）—— 轮次导航一次请求补齐未加载轮次
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/(.+)\/round-summaries$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/round-summaries$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionRoundSummaries(req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/messages$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/messages$/, res);
    if (sid === null) return true;
    await handleAddSessionMessage(handlerCtx, req, res, sid);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.match(/^\/v1\/sessions\/(.+)\/messages\/(.+)$/)
  ) {
    const match = url.match(/^\/v1\/sessions\/(.+)\/messages\/(.+)$/);
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/messages\/(.+)$/,
      res
    );
    if (sid === null) return true;
    await handleDeleteMessage(handlerCtx, req, res, sid, match![2]);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/sessions\/(.+)\/messages\/truncate$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/messages\/truncate$/,
      res
    );
    if (sid === null) return true;
    await handleTruncateMessages(handlerCtx, req, res, sid);
    return true;
  }
  if (
    method === 'PUT' &&
    url.match(/^\/api\/session\/(.+)\/message\/(.+)\/blocks$/)
  ) {
    const match = url.match(/^\/api\/session\/(.+)\/message\/(.+)\/blocks$/);
    const sid = requireSessionId(
      url,
      /^\/api\/session\/(.+)\/message\/(.+)\/blocks$/,
      res
    );
    if (sid === null) return true;
    await handleUpdateMessageBlocks(handlerCtx, req, res, sid, match![2]);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/streaming$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/streaming$/, res);
    if (sid === null) return true;
    await handleSessionStreamingStatus(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-05：生效工作目录（会话自定义 / 项目目录 / 兜底）+ 来源 + 可用性 + 流式态
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/workspace$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/workspace$/, res);
    if (sid === null) return true;
    await handleGetSessionWorkspace(handlerCtx, req, res, sid);
    return true;
  }
  // Phase 2.1：会话工作区只读文件（stat/read/read-bytes/list/search）
  if (method === 'GET') {
    const workspaceFilesRoute =
      /^\/v1\/sessions\/(.+)\/workspace-files\/(stat|read|read-bytes|list|search|changes)$/;
    const match = url.match(workspaceFilesRoute);
    if (match) {
      const sid = requireSessionId(url, workspaceFilesRoute, res);
      if (sid === null) return true;
      const op = match[2] as keyof typeof WORKSPACE_FILE_HANDLERS;
      await WORKSPACE_FILE_HANDLERS[op](handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-02（B4）：停止后端该会话的回复（含审批后续跑 —— 本页无本地 controller）
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/stop$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/stop$/, res);
    if (sid === null) return true;
    await handleStopSessionStream(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-11-18（Spec `.trae/specs/stream-attach.md`）：只读接入正在输出的这一轮（SSE）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/attach$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/attach$/, res);
    if (sid === null) return true;
    await handleAttachStream(handlerCtx, req, res, sid);
    return true;
  }
  return false;
}

/**
 * 检查点 / 续跑段（latest 三方法、resume、continue）（P3-2，2026-11-16：由下方分发函数
 * **原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchSessionCheckpointResumeRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/(.+)\/checkpoints\/latest$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/checkpoints\/latest$/,
      res
    );
    if (sid === null) return true;
    await handleLatestCheckpoint(handlerCtx, req, res, sid);
    return true;
  }
  // P1 修复：abortRecovery 三段链路补全（此前仅 GET，POST/DELETE 均 404）
  if (
    method === 'POST' &&
    url.match(/^\/v1\/sessions\/(.+)\/checkpoints\/latest$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/checkpoints\/latest$/,
      res
    );
    if (sid === null) return true;
    await handleSaveLatestCheckpoint(handlerCtx, req, res, sid);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.match(/^\/v1\/sessions\/(.+)\/checkpoints\/latest$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/checkpoints\/latest$/,
      res
    );
    if (sid === null) return true;
    await handleDeleteLatestCheckpoint(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/resume$/)) {
    await handleResumeChat(handlerCtx, req, res);
    return true;
  }
  // T3-12（2026-10-13）：独立「长程继续」入口 —— 对 **guard** 挂起（熵门禁/轮上限）触发续跑；
  // 与 `/resume`（按 checkpoint_id 重放流）不同：本端点走协调器 release + 既有续跑通道。
  // 门控 `FEATURE_GUARD_SUSPEND`（默认关）⇒ 关时 404（零行为变更）。
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/continue$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/continue$/, res);
    if (sid === null) return true;
    await handleContinueSession(res, sid);
    return true;
  }
  return false;
}

/**
 * 会话生命周期段（详情 / 切换 / 重命名 / 标题 / 元数据 / 压缩 / 批删 / 修剪）
 * （P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变 —— 泛型 `([^/]+)$`
 * 仍在各子路径路由之后）。
 * @returns true 表示已匹配并处理
 */
async function dispatchSessionLifecycleRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // BUG-4 修复：泛型路由改为 ([^/]+)，避免贪婪吞掉子路径路由
  // （原 (.+) 会让 /v1/sessions/abc/memory 被此处匹配为 sid=abc/memory，随后被
  // 白名单校验拒绝恒 400，导致 :id/memory 功能不可达。改为单段匹配后，
  // 子路径路由（memory 等）可被其后的具体路由正确命中。）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/([^/]+)$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/([^/]+)$/, res);
    if (sid === null) return true;
    await handleGetSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/switch$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/switch$/, res);
    if (sid === null) return true;
    await handleSwitchSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/sessions\/(.+)$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)$/, res);
    if (sid === null) return true;
    await handleRenameSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/title$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/title$/, res);
    if (sid === null) return true;
    await handleGenerateTitle(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'PATCH' && url.match(/^\/v1\/sessions\/(.+)\/meta$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/meta$/, res);
    if (sid === null) return true;
    await handleUpdateSessionMeta(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/compact$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/compact$/, res);
    if (sid === null) return true;
    await handleCompactSession(handlerCtx, req, res, sid);
    return true;
  }
  // A′（2026-09-23）：按显式 id 列表批删（前端"清空历史"用 1 个请求替代 N 个逐条 DELETE）。
  // 注册位置与 `POST /v1/sessions/prune` 同级、且在**任何带 :id 的通配 POST 路由之前**：
  // 本文件中所有 POST 通配均为「前缀 + 固定后缀」形式（/messages、/switch、/title、/compact、
  // /fork 等），`/v1/sessions/batch-delete` 不会与它们中的任何一个匹配；此处的精确匹配
  // `url === ...` 更是零歧义（route-table 中本分发器即首个消费者，无更早的通配截流）。
  if (method === 'POST' && url === '/v1/sessions/batch-delete') {
    await handleBatchDeleteSessions(handlerCtx, req, res);
    return true;
  }
  // P2-22 修复：后端 pruneNow 为全量修剪（无单会话实现），原路由带 :id 造成
  // "修剪指定会话"的误导语义（实际修剪全部）。改为全量路由 /v1/sessions/prune。
  if (method === 'POST' && url.match(/^\/v1\/sessions\/prune$/)) {
    await handlePruneSession(handlerCtx, req, res);
    return true;
  }
  return false;
}

/**
 * 转向（Steering）段（P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchSessionSteerRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Steering (Phase 3) ----
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/steer$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/steer$/, res);
    if (sid === null) return true;
    await handleSteerSession(req, res, handlerCtx, sid);
    return true;
  }
  return false;
}

/** GET /v1/sessions/trash */
export async function handleListSessionTrash(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const items = await getCoreAPI().listSessionTrash();
    sendJsonPayload(req, res, { items }, 200);
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_trash_list',
      rethrow: false,
    });
    sendError(res, err, 500);
  }
}

/** POST /v1/sessions/:id/restore */
export async function handleRestoreSessionTrash(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  ctx?: HandlerCtx
): Promise<void> {
  try {
    let trashId: string | undefined;
    const rawBody = (await readRequestBody(req)).trim();
    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody) as { trashId?: unknown };
        if (typeof parsed?.trashId === 'string' && parsed.trashId.trim()) {
          trashId = parsed.trashId.trim();
        } else if (parsed?.trashId !== undefined) {
          sendApiError(res, {
            status: 400,
            code: 'SESSION_TRASH_INVALID',
            message: '回收站条目无效',
          });
          return;
        }
      } catch {
        // @ignore-catch — 非法 JSON body 直接返回 400，不进入通用错误上报
        sendApiError(res, {
          status: 400,
          code: 'SESSION_TRASH_INVALID',
          message: '回收站条目无效',
        });
        return;
      }
    }
    const result = await getCoreAPI().restoreSessionFromTrash(
      sessionId,
      trashId
    );
    if (result.ok) {
      // #2898：恢复后把会话重新挂入项目 sessionIds 账本（计数/排序恢复）
      let restoredProjectId: string | undefined;
      try {
        const restored = await getCoreAPI().getSession(sessionId, {
          skipMessageCounts: true,
        });
        const meta = restored?.metadata as Record<string, unknown> | undefined;
        await updateWorkspaceSessionLedger(sessionId, meta, 'attach');
        const rawProjectId = meta?.projectId ?? meta?.workspaceId;
        if (typeof rawProjectId === 'string' && rawProjectId.trim()) {
          restoredProjectId = rawProjectId.trim();
        }
      } catch (err) {
        await handleError(err, {
          module: 'infra:http',
          action: 'session_trash_restore_ledger',
          context: { sessionId },
          rethrow: false,
        });
      }
      // #2854：恢复后广播，其他窗口/客户端立即刷新列表；路由侧监听 session:created
      ctx?.broadcastEvent('session:created', { id: sessionId });
      ctx?.broadcastEvent('session:restored', { id: sessionId });
      if (restoredProjectId) {
        ctx?.broadcastEvent('project:changed', {
          action: 'session_restored',
          projectId: restoredProjectId,
        });
      }
      sendJsonPayload(req, res, { ok: true, sessionId }, 200);
      return;
    }
    if (result.reason === 'not_found') {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_TRASH_NOT_FOUND',
        message: '回收站中未找到该会话',
      });
      return;
    }
    if (result.reason === 'already_exists') {
      sendApiError(res, {
        status: 409,
        code: 'SESSION_ALREADY_EXISTS',
        message: '该会话已存在',
      });
      return;
    }
    sendApiError(res, {
      status: 400,
      code: 'SESSION_TRASH_INVALID',
      message: '回收站条目无效',
    });
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_trash_restore',
      context: { sessionId },
      rethrow: false,
    });
    sendError(res, err, 500);
  }
}

/**
 * 会话工作目录只读接口（2026-12-05，方案 `会话工作目录显示与修改-方案.md` §5.2）。
 *
 * `GET /v1/sessions/:id/workspace`
 *   → `{ effectiveCwd, source, configuredWorkspace, projectId, roots, status, strict, isStreaming }`
 *
 * 分层：handler 属 infrastructure（service 层），解析实现属 app 层 ⇒ 一律经 `CoreAPI` 端口，
 * 本文件不 import `@modules/chat/**`。
 */

export async function handleGetSessionWorkspace(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    // 与会话详情同口径：先确保会话已载入（注册宿主可解析）+ 持久层仍存在/归属当前身份
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const info = await coreAPI.getSessionWorkspaceInfo(sessionId);
    if (!info) {
      sendNotFound(res, 'Session not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(info));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'get_session_workspace',
      context: { sessionId },
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Internal server error',
      });
    }
  }
}

/**
 * 按需回补单条会话消息的更早过程块。
 * GET /v1/sessions/:sessionId/messages/:messageId/blocks?offset=&limit=
 */

const SESSION_MESSAGE_BLOCKS_DEFAULT_PAGE_SIZE = 40;
const SESSION_MESSAGE_BLOCKS_MAX_PAGE_SIZE = 80;

export async function handleGetSessionMessageBlocks(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  messageId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    // #2858：按 messageId 精确定位，仅回传/注入目标消息，避免路由层全量取会话消息
    const result = await coreAPI.getSessionMessages(sessionId, { messageId });
    const messages = Array.isArray(result)
      ? result
      : result &&
          typeof result === 'object' &&
          Array.isArray((result as { messages?: unknown }).messages)
        ? (result as { messages: Array<{ id: string; blocks?: unknown }> })
            .messages
        : [];
    const message = messages.find((item) => item.id === messageId);
    if (!message) {
      sendNotFound(res, 'Message not found');
      return;
    }
    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(limitRaw, 1), SESSION_MESSAGE_BLOCKS_MAX_PAGE_SIZE)
      : SESSION_MESSAGE_BLOCKS_DEFAULT_PAGE_SIZE;
    const offsetRaw = Number.parseInt(url.searchParams.get('offset') ?? '', 10);
    const total = blocks.length;
    const start = Number.isFinite(offsetRaw)
      ? Math.min(Math.max(offsetRaw, 0), total)
      : Math.max(0, total - limit);
    const end = Math.min(total, start + limit);
    sendJsonPayload(req, res, {
      blocks: blocks.slice(start, end),
      offset: start,
      total,
      hasEarlier: start > 0,
      hasLater: end < total,
    });
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'get_message_blocks_error',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Failed to load message blocks' },
        })
      );
    }
  }
}

/**
 * dispatchChatSessionRoutes — chat-session-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchChatSessionRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  // P3-2（2026-11-16）：各分段原样外移；调用顺序与匹配顺序一致
  // ---- SSE Event Bus ----
  if (await dispatchEventsRoute(req, res, url)) return true;
  // ---- Chat ----
  if (await dispatchSessionChatRoutes(req, res, url, handlerCtx)) return true;
  // ---- Session（基础 CRUD）----
  if (await dispatchSessionBasicRoutes(req, res, url, handlerCtx)) return true;
  // ---- Session 消息 / 检查点续跑 / 生命周期 / 可观测 / 转向 ----
  if (await dispatchSessionMessageRoutes(req, res, url, handlerCtx))
    return true;
  if (await dispatchSessionCheckpointResumeRoutes(req, res, url, handlerCtx))
    return true;
  if (await dispatchSessionLifecycleRoutes(req, res, url, handlerCtx))
    return true;
  if (await dispatchSessionObservabilityRoutes(req, res, url, handlerCtx))
    return true;
  if (await dispatchSessionSteerRoutes(req, res, url, handlerCtx)) return true;
  return false;
}
