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
import { isValidSessionIdFormat, sendInvalidSessionId } from '../handler-utils';
import { handleEvents } from '../../LocalHTTPServiceSSE';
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
  handleClearAllSessions,
  handleCompactSession,
  handleCreateSession,
  handleDeleteSession,
  handleGenerateTitle,
  handleGetCurrentSession,
  handleGetSession,
  handleGetSessionMemory,
  handleGetSessionMessages,
  handleGetSessionRoundSummaries,
  handleGetSessionTimeline,
  handleGetSessionEvents,
  handleGetSessionStats,
  handleExportSessionEvents,
  handleForkSession,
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
import { handleGetSessionMessageBlocks } from '../session-message-blocks-handler';
import { handleGetSessionObservation } from '../session-observation-handlers';
import { handleExportSessionTranscript } from '../session-export-handler';
import {
  handleGetSessionReferenceContext,
  handleResolveSessionReferences,
} from '../session-reference-handler';
import {
  handleGetSessionProjection,
  handleListSessionProjections,
} from '../session-projection-handler';
import { handleGetSessionTurnOutline } from '../session-turn-outline-handler';
import { handleSearchSessionEvents } from '../session-event-search-handler';
import { handleGetSessionEventTrace } from '../session-event-relations-handler';
import { handleRevertSessionTurn } from '../session-turn-revert-handler';
import { handleImportExternalSession } from '../session-external-import-handler';
import { handleDiscoverExternalSessions } from '../session-external-import-discovery-handler';
import { handleSearchSessionOccurrences } from '../session-search-occurrences-handler';
import { handleGetSessionTelemetry } from '../session-telemetry-handler';
import {
  handleListRecoveryCandidates,
  handleSetRecoveryDecision,
} from '../session-recovery-handler';
import {
  handleArchiveUnusedSideChat,
  handleCreateSideChat,
} from '../session-sidechat-handler';
import {
  handleDeleteSessionAttachment,
  handleFindSessionAttachmentOwners,
  handleListSessionAttachments,
  handleUpsertSessionAttachment,
} from '../session-attachments-handler';
import { handleSearchAllSessionsEvents } from '../session-global-event-search-handler';
import { handleStreamAllSessionsEvents } from '../session-global-event-search-stream-handler';
import {
  handleArchiveSession,
  handleGetSessionLineage,
  handleGetSessionReadState,
  handleUpdateSessionReadState,
} from '../session-organization-handlers';
import {
  handleCancelSessionInput,
  handleGetSessionInputQueue,
  handleReorderSessionInputs,
  handleStartSessionInput,
  handleUpdateSessionInput,
} from '../session-input-queue-handler';
// 2026-12-05（会话工作目录显示与修改）：生效工作目录只读快照
import { handleGetSessionWorkspace } from '../session-workspace-handlers';
import {
  handleListSessionTrash,
  handleRestoreSessionTrash,
} from '../session-trash-handler';
import { WORKSPACE_FILE_HANDLERS } from '../session-workspace-files-handler';
import { handleSteerSession } from '../steer-handlers';
import {
  handleDeleteLatestCheckpoint,
  handleSaveLatestCheckpoint,
} from '../checkpoint-handlers';
// T3-12（2026-10-13）：独立「长程继续」入口（guard 挂起续跑）
import { handleContinueSession } from '../session-continue-handler';

/**
 * 提取并校验 URL 中的 sessionId（P0 路径穿越修复）。
 * 合法返回 sessionId；非法已发送 400 并返回 null。
 */
function requireSessionId(
  url: string,
  pattern: RegExp,
  res: http.ServerResponse
): string | null {
  const sid = url.match(pattern)![1];
  if (!isValidSessionIdFormat(sid)) {
    sendInvalidSessionId(res, sid);
    return null;
  }
  return sid;
}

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
    await handleRestoreSessionTrash(req, res, sid);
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
 * 会话可观测段的辅助精确路由（附件/投影/引用/导出/外部导入/全局搜索）。
 * 拆分以降低 dispatchSessionObservabilityRoutes 的圈复杂度。
 */
async function dispatchSessionAuxiliaryObservabilityRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/recovery\/candidates(\?.*)?$/)
  ) {
    await handleListRecoveryCandidates(handlerCtx, req, res);
    return true;
  }
  {
    const sideChatArchiveMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/side-chat\/archive-if-unused(?:\?.*)?$/
    );
    if (method === 'POST' && sideChatArchiveMatch) {
      const sid = decodeURIComponent(sideChatArchiveMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleArchiveUnusedSideChat(handlerCtx, req, res, sid);
      return true;
    }
  }
  {
    const sideChatMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/side-chat(?:\?.*)?$/
    );
    if (method === 'POST' && sideChatMatch) {
      const sid = decodeURIComponent(sideChatMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleCreateSideChat(handlerCtx, req, res, sid);
      return true;
    }
  }
  {
    const decisionMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/recovery-decision(?:\?.*)?$/
    );
    if (method === 'POST' && decisionMatch) {
      const sid = decodeURIComponent(decisionMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleSetRecoveryDecision(handlerCtx, req, res, sid);
      return true;
    }
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/attachments\/owners(\?.*)?$/)
  ) {
    await handleFindSessionAttachmentOwners(handlerCtx, req, res);
    return true;
  }
  {
    const attachmentMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/attachments(?:\?.*)?$/
    );
    if (attachmentMatch && (method === 'GET' || method === 'PUT')) {
      const sid = decodeURIComponent(attachmentMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      if (method === 'GET') {
        await handleListSessionAttachments(handlerCtx, req, res, sid);
      } else {
        await handleUpsertSessionAttachment(handlerCtx, req, res, sid);
      }
      return true;
    }
    const deleteMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/attachments\/([^/?]+)\/([^/?]+)(?:\?.*)?$/
    );
    if (method === 'DELETE' && deleteMatch) {
      const sid = decodeURIComponent(deleteMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleDeleteSessionAttachment(
        handlerCtx,
        req,
        res,
        sid,
        decodeURIComponent(deleteMatch[2]),
        decodeURIComponent(deleteMatch[3])
      );
      return true;
    }
  }
  {
    const projectionListMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/projections(\?.*)?$/
    );
    if (method === 'GET' && projectionListMatch) {
      const sid = decodeURIComponent(projectionListMatch[1]);
      await handleListSessionProjections(handlerCtx, req, res, sid);
      return true;
    }
    const projectionKeyMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/projections\/([^/?]+)(\?.*)?$/
    );
    if (method === 'GET' && projectionKeyMatch) {
      const sid = decodeURIComponent(projectionKeyMatch[1]);
      const key = decodeURIComponent(projectionKeyMatch[2]);
      await handleGetSessionProjection(handlerCtx, req, res, sid, key);
      return true;
    }
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/references\/context(\?.*)?$/)
  ) {
    await handleGetSessionReferenceContext(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/references\/resolve(\?.*)?$/)
  ) {
    await handleResolveSessionReferences(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET') {
    const exportPath = url.replace(/\?.*$/, '');
    if (
      exportPath.startsWith('/v1/sessions/') &&
      exportPath.endsWith('/export') &&
      !exportPath.endsWith('/events/export')
    ) {
      const sid = exportPath.slice('/v1/sessions/'.length, -'/export'.length);
      if (sid && !sid.includes('/')) {
        await handleExportSessionTranscript(handlerCtx, req, res, sid);
        return true;
      }
    }
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/sessions\/import-external(\?.*)?$/)
  ) {
    await handleImportExternalSession(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/search\/events\/stream(\?.*)?$/)
  ) {
    await handleStreamAllSessionsEvents(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/search\/events(\?.*)?$/)
  ) {
    await handleSearchAllSessionsEvents(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/import-external\/candidates(\?.*)?$/)
  ) {
    await handleDiscoverExternalSessions(handlerCtx, req, res);
    return true;
  }
  return false;
}

/**
 * 会话可观测段（记忆 / 事件导出与事件流 / 统计 / fork / 删除会话与清空）
 * （P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchSessionObservabilityRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/memory$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/memory$/, res);
    if (sid === null) return true;
    await handleGetSessionMemory(handlerCtx, req, res, sid);
    return true;
  }
  if (
    await dispatchSessionAuxiliaryObservabilityRoutes(req, res, url, handlerCtx)
  ) {
    return true;
  }
  // 2026-12-25：事件关系追踪（须在通用 /events 路由之前精确匹配）
  {
    const traceMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/events\/([0-9]+)\/trace(?:\?.*)?$/
    );
    if (method === 'GET' && traceMatch) {
      const sid = decodeURIComponent(traceMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleGetSessionEventTrace(
        handlerCtx,
        req,
        res,
        sid,
        traceMatch[2]
      );
      return true;
    }
  }
  // 2026-12-26：会话遥测导出（精确匹配）
  {
    const telemetryMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/telemetry(?:\?.*)?$/
    );
    if (method === 'GET' && telemetryMatch) {
      const sid = decodeURIComponent(telemetryMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleGetSessionTelemetry(handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-26：会话内 occurrence 搜索（精确匹配，须在带参事件路由之前）
  {
    const occMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/search\/occurrences(?:\?.*)?$/
    );
    if (method === 'GET' && occMatch) {
      const sid = decodeURIComponent(occMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleSearchSessionOccurrences(handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-25：turn 级就地 revert（历史前缀区间替换）
  {
    const revertMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/revert-turn(?:\?.*)?$/
    );
    if (method === 'POST' && revertMatch) {
      const sid = decodeURIComponent(revertMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleRevertSessionTurn(handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-25：会话读状态 / 归档 / 血缘
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/read-state$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/read-state$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionReadState(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/read-state$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/read-state$/,
      res
    );
    if (sid === null) return true;
    await handleUpdateSessionReadState(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/archive$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/archive$/, res);
    if (sid === null) return true;
    await handleArchiveSession(handlerCtx, req, res, sid, true);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/unarchive$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/unarchive$/, res);
    if (sid === null) return true;
    await handleArchiveSession(handlerCtx, req, res, sid, false);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/lineage$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/lineage$/, res);
    if (sid === null) return true;
    await handleGetSessionLineage(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-25：运行中输入队列查询/编辑/重排/提前开始/取消
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/input-queue$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/input-queue$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionInputQueue(handlerCtx, req, res, sid);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/sessions\/(.+)\/input-queue\/reorder$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/input-queue\/reorder$/,
      res
    );
    if (sid === null) return true;
    await handleReorderSessionInputs(handlerCtx, req, res, sid);
    return true;
  }
  {
    const startMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/input-queue\/([^/?]+)\/start(?:\?.*)?$/
    );
    if (method === 'POST' && startMatch) {
      const sid = decodeURIComponent(startMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleStartSessionInput(
        handlerCtx,
        req,
        res,
        sid,
        decodeURIComponent(startMatch[2])
      );
      return true;
    }
    const itemMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/input-queue\/([^/?]+)(?:\?.*)?$/
    );
    if (itemMatch && (method === 'PATCH' || method === 'DELETE')) {
      const sid = decodeURIComponent(itemMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      const inputId = decodeURIComponent(itemMatch[2]);
      if (method === 'PATCH') {
        await handleUpdateSessionInput(handlerCtx, req, res, sid, inputId);
      } else {
        await handleCancelSessionInput(handlerCtx, req, res, sid, inputId);
      }
      return true;
    }
  }
  if (method === 'DELETE' && url.match(/^\/v1\/sessions\/(.+)\/steer\/(.+)$/)) {
    const match = url.match(/^\/v1\/sessions\/(.+)\/steer\/(.+)$/);
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/steer\/(.+)$/,
      res
    );
    if (sid === null) return true;
    await handleCancelSessionInput(handlerCtx, req, res, sid, match![2]);
    return true;
  }
  // 2026-12-25：全日志 turn outline（事件 seq 锚点 + settled 回复预览）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/turn-outline$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/turn-outline$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionTurnOutline(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-25：全日志结构化事件搜索
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/(.+)\/events\/search(\?.*)?$/)
  ) {
    const sid = requireSessionId(
      url.replace(/\?.*$/, ''),
      /^\/v1\/sessions\/(.+)\/events\/search$/,
      res
    );
    if (sid === null) return true;
    await handleSearchSessionEvents(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-25：会话读取切面 opening 快照（Observation + liveTurnSnapshot）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/observation$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/observation$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionObservation(handlerCtx, req, res, sid);
    return true;
  }
  // P7（2026-08-25）：事件导出（jsonl/json，fromSeq/toSeq）
  // GET /v1/sessions/:id/events/export?format=jsonl|json&fromSeq&toSeq
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/events\/export$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/events\/export$/,
      res
    );
    if (sid === null) return true;
    await handleExportSessionEvents(handlerCtx, req, res, sid);
    return true;
  }
  // M1 事件溯源：获取会话事件流
  // GET /v1/sessions/:id/events?fromSeq=X&toSeq=Y&types=a,b&limit=N
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/events$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/events$/, res);
    if (sid === null) return true;
    await handleGetSessionEvents(handlerCtx, req, res, sid);
    return true;
  }
  // D7（2026-08-24）：事件投影统计
  // GET /v1/sessions/:id/stats — 消息/工具/轮次/压缩统计（与 /v1/usage 维度不同）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/stats$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/stats$/, res);
    if (sid === null) return true;
    await handleGetSessionStats(handlerCtx, req, res, sid);
    return true;
  }
  // D3（2026-08-24）：事件级 fork
  // POST /v1/sessions/:id/fork — body: { boundary?, childTitle? }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/fork$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/fork$/, res);
    if (sid === null) return true;
    await handleForkSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/sessions\/(.+)$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)$/, res);
    if (sid === null) return true;
    await handleDeleteSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/sessions') {
    await handleClearAllSessions(handlerCtx, req, res);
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
