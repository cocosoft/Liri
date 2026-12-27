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
 * auth-access-routes.ts — dispatchAuthAccessRoutes
 *
 * 由 route-table.ts 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 * 保持与拆分前完全一致的匹配顺序与 handler 调用。
 */

import type http from 'http';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../handler-utils';
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMe,
  handleAuthPermissions,
  handleAuthRegister,
} from '../auth-handlers';
import {
  handleCreateApiKey,
  handleDeleteApiKey,
  handleListApiKeys,
} from '../apikey-handlers';
import {
  handleFileOpen,
  handleFilePaths,
  handleFilePreview,
  handleFileRead,
  handleFileResolvePath,
} from '../file-access-handlers';
import {
  handleCreateAgentRole,
  handleDeleteAgentRole,
  handleGetAgentRole,
  handleListAgentRoles,
  handleUpdateAgentRole,
} from '../agent-role-handlers';
import {
  handleMediaSubtitleDownload,
  handleMediaSubtitleGenerate,
} from '../media-handlers';

/**
 * dispatchAuthAccessRoutes — auth-access-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchAuthAccessRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Auth / OAuth Provider / API Keys ----
  if (await dispatchAuthAndKeyRoutes(method, url, req, res)) return true;

  // ---- File Open/Read/Paths/Resolve/Preview ----
  if (await dispatchFileAccessRoutes(method, url, req, res, handlerCtx))
    return true;

  // ---- Agent Roles / Agent Control ----
  if (await dispatchAgentRoutes(method, url, req, res, handlerCtx)) return true;

  // ---- Health ----
  if (await dispatchHealthRoute(method, url, res)) return true;

  // ---- Media Subtitle ----
  if (await dispatchMediaRoutes(method, url, req, res)) return true;

  // ---- Model Management API (Providers / Usage / Balance / Pricing) ----
  const handled = await (
    await getCoreAPI().getAiOpsPort()
  ).tryHandleAiModelRoute(req, res);
  if (handled) return true;

  // ---- Office / doc 模块 API ----
  if (await dispatchOfficeDocRoutes(method, url, req, res)) return true;

  // ---- Office / mail 模块 API ----
  if (await dispatchMailRoutes(method, url, req, res)) return true;

  // ---- Office / calendar 模块 API ----
  if (await dispatchCalendarRoutes(method, url, req, res)) return true;

  // ---- Git Context (Phase 3) ----
  if (method === 'GET' && url === '/v1/git/status') {
    // 2026-09-30（台账 D-85，C1「口径 C」）：改经 CoreAPI 门面取值，消除 service → app 跨层引用。
    // 行为逐字保持：非仓库 → { isGitRepo: false }；仓库且 status 为 null → { isGitRepo: true }。
    const snapshot = await getCoreAPI().getGitContextSnapshot();
    const payload = snapshot.isGitRepo
      ? { isGitRepo: true, ...(snapshot.status ?? {}) }
      : { isGitRepo: false };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
    return true;
  }
  return false;
}

/**
 * T3（2026-11-17）：Auth / OAuth Provider / API Keys 三段（原样搬出 `dispatchAuthAccessRoutes`）。
 * @returns true 表示已匹配并处理
 */
async function dispatchAuthAndKeyRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  // ---- Auth ----
  if (method === 'POST' && url === '/v1/auth/login') {
    await handleAuthLogin(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/auth/register') {
    await handleAuthRegister(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/auth/logout') {
    await handleAuthLogout(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/auth/me') {
    await handleAuthMe(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/auth/permissions') {
    await handleAuthPermissions(req, res);
    return true;
  }

  // ---- OAuth Provider 运维入口（M3）----
  if (method === 'GET' && url === '/v1/oauth/providers') {
    const { handleListOAuthProviders } = await import('../oauth-handlers');
    await handleListOAuthProviders(req, res);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/oauth\/providers\/(.+)$/)) {
    const { handleUpdateOAuthProvider } = await import('../oauth-handlers');
    await handleUpdateOAuthProvider(
      req,
      res,
      url.match(/^\/v1\/oauth\/providers\/(.+)$/)![1]
    );
    return true;
  }

  // ---- API Keys ----
  if (method === 'GET' && url === '/v1/apikeys') {
    await handleListApiKeys(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/apikeys') {
    await handleCreateApiKey(req, res);
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/apikeys\/(.+)$/)) {
    await handleDeleteApiKey(req, res, url.match(/^\/v1\/apikeys\/(.+)$/)![1]);
    return true;
  }
  return false;
}

/**
 * T3（2026-11-17）：文件打开 / 读取 / 路径 / 预览 / 流式（原样搬出）。
 * `handlerCtx` 与拆分前同口径透传。
 */
async function dispatchFileAccessRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  if (method === 'GET' && url === '/api/file/open') {
    await handleFileOpen(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/api/file/read') {
    await handleFileRead(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/api/file/paths') {
    await handleFilePaths(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/api/file/resolve-path') {
    await handleFileResolvePath(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/api/file/preview') {
    await handleFilePreview(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/api/file/stream')) {
    const { handleFileStream } = await import('../memory-handlers');
    await handleFileStream(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/api/file/html/')) {
    const { handleFileHtmlServe } = await import('../file-access-handlers');
    await handleFileHtmlServe(req, res);
    return true;
  }
  return false;
}

/**
 * T3（2026-11-17）：Agent Roles 与 Agent Control（原样搬出；顺序不变 —— 精确在前、带参在后）。
 */
async function dispatchAgentRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  /** 解码路径参数；非法百分号编码回退原值（由 store 查无此项返回 404，不抛 500） */
  const decodeRouteSegment = (raw: string): string => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  };
  if (method === 'GET' && url === '/v1/agent-roles') {
    await handleListAgentRoles(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/agent-roles\/([^/]+)$/)) {
    const agentId = decodeRouteSegment(
      url.match(/^\/v1\/agent-roles\/([^/]+)$/)![1]
    );
    await handleGetAgentRole(handlerCtx, req, res, agentId);
    return true;
  }
  if (method === 'POST' && url === '/v1/agent-roles') {
    await handleCreateAgentRole(handlerCtx, req, res);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/agent-roles\/([^/]+)$/)) {
    const agentId = decodeRouteSegment(
      url.match(/^\/v1\/agent-roles\/([^/]+)$/)![1]
    );
    await handleUpdateAgentRole(handlerCtx, req, res, agentId);
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/agent-roles\/([^/]+)$/)) {
    const agentId = decodeRouteSegment(
      url.match(/^\/v1\/agent-roles\/([^/]+)$/)![1]
    );
    await handleDeleteAgentRole(handlerCtx, req, res, agentId);
    return true;
  }

  // ---- Agent Control（O10a① Tier2 归属校验 + E2 暂停开关的用户入口）----
  if (method === 'GET' && url === '/v1/agents/catalog') {
    const { handleListAgentCatalog } =
      await import('../agent-control-handlers');
    await handleListAgentCatalog(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/agents/usage') {
    const { handleGetAgentUsage } = await import('../agent-control-handlers');
    await handleGetAgentUsage(handlerCtx, req, res);
    return true;
  }
  // P1-1（2026-12-03）：循环运行台账（ReAct / TAOR / PDCA / cron / selfWake）
  if (
    method === 'GET' &&
    (url === '/v1/agents/loops' || url.startsWith('/v1/agents/loops?'))
  ) {
    const { handleListAgentLoops } = await import('../agent-control-handlers');
    await handleListAgentLoops(handlerCtx, req, res);
    return true;
  }
  // P3-3（2026-12-03）：影子账本只读查询（`LOOP_SHADOW=observe` 时只记录不执行的候选）
  if (
    method === 'GET' &&
    (url === '/v1/agents/loops/shadow' ||
      url.startsWith('/v1/agents/loops/shadow?'))
  ) {
    const { handleListLoopShadow } = await import('../agent-control-handlers');
    await handleListLoopShadow(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/agents/control') {
    const { handleGetAgentControl } = await import('../agent-control-handlers');
    await handleGetAgentControl(handlerCtx, req, res);
    return true;
  }
  // T8：运行台账只读查询（`limit` 从 req.url 解析；故此处兼容带查询串的形态）
  if (
    method === 'GET' &&
    (url === '/v1/agents/runs' || url.startsWith('/v1/agents/runs?'))
  ) {
    const { handleListAgentRuns } = await import('../agent-control-handlers');
    await handleListAgentRuns(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/agents/pause') {
    const { handlePauseAgentSpawn } = await import('../agent-control-handlers');
    await handlePauseAgentSpawn(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/agents/resume') {
    const { handleResumeAgentSpawn } =
      await import('../agent-control-handlers');
    await handleResumeAgentSpawn(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/agents\/([^/]+)\/stop$/)) {
    const agentId = decodeRouteSegment(
      url.match(/^\/v1\/agents\/([^/]+)\/stop$/)![1]
    );
    const { handleStopAgent } = await import('../agent-control-handlers');
    await handleStopAgent(handlerCtx, req, res, agentId);
    return true;
  }
  return false;
}

/** T3（2026-11-17）：健康检查（原样搬出；指标缺失不影响 200）。 */
async function dispatchHealthRoute(
  method: string,
  url: string,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'GET' && url === '/health') {
    let dream;
    try {
      // 2026-09-30（台账 D-87，C1「口径 C」）：改经 CoreAPI 门面，消除 service → app 跨层引用
      dream = await getCoreAPI().readDreamMetrics();
    } catch {
      // 指标文件不存在或读取失败，不影响健康检查
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ status: 'ok', service: 'LocalHTTPService', dream })
    );
    return true;
  }
  return false;
}

/** T3（2026-11-17）：媒体字幕生成 / 下载（原样搬出）。 */
async function dispatchMediaRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'POST' && url === '/v1/media/subtitle') {
    await handleMediaSubtitleGenerate(req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/media\/subtitle\/(.+)\/download$/)
  ) {
    await handleMediaSubtitleDownload(
      req,
      res,
      url.match(/^\/v1\/media\/subtitle\/(.+)\/download$/)![1]
    );
    return true;
  }
  return false;
}

/** T3（2026-11-17）：Office CLI 与 doc 模块 API（原样搬出）。 */
async function dispatchOfficeDocRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'GET' && url === '/v1/officecli/status') {
    const { handleOfficeCLIStatus } = await import('@modules/doc');
    await handleOfficeCLIStatus(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/officecli/install') {
    const { handleOfficeCLIInstall } = await import('@modules/doc');
    await handleOfficeCLIInstall(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/officecli/install/cancel') {
    const { handleOfficeCLICancel } = await import('@modules/doc');
    await handleOfficeCLICancel(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/doc/status') {
    const { handleDocStatus } = await import('@modules/doc');
    await handleDocStatus(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/doc/capabilities') {
    const { handleDocCapabilities } = await import('@modules/doc');
    await handleDocCapabilities(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/detect') {
    const { handleDocDetect } = await import('@modules/doc');
    await handleDocDetect(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/doc/templates/remote') {
    const { handleDocRemoteTemplatesList } = await import('@modules/doc');
    await handleDocRemoteTemplatesList(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/templates/remote/install') {
    const { handleDocRemoteTemplateInstall } = await import('@modules/doc');
    await handleDocRemoteTemplateInstall(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/templates/remote/uninstall') {
    const { handleDocRemoteTemplateUninstall } = await import('@modules/doc');
    await handleDocRemoteTemplateUninstall(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/history')) {
    const { handleDocHistory } = await import('@modules/doc');
    await handleDocHistory(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/undo') {
    const { handleDocUndo } = await import('@modules/doc');
    await handleDocUndo(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/edit') {
    const { handleDocEdit } = await import('@modules/doc');
    await handleDocEdit(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/create') {
    const { handleDocCreate } = await import('@modules/doc');
    await handleDocCreate(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/rename') {
    const { handleDocRename } = await import('@modules/doc');
    await handleDocRename(req, res);
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/doc/delete')) {
    const { handleDocDelete } = await import('@modules/doc');
    await handleDocDelete(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/upload') {
    const { handleDocUpload } = await import('@modules/doc');
    await handleDocUpload(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/download')) {
    const { handleDocDownload } = await import('@modules/doc');
    await handleDocDownload(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/export')) {
    const { handleDocExport } = await import('@modules/doc');
    await handleDocExport(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/print')) {
    const { handleDocPrint } = await import('@modules/doc');
    await handleDocPrint(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/graph')) {
    const { handleDocGraph } = await import('@modules/doc');
    await handleDocGraph(req, res);
    return true;
  }
  return false;
}

/** T3（2026-11-17）：mail 模块 API（原样搬出；`config` 精确匹配先于泛匹配）。 */
async function dispatchMailRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'GET' && url === '/v1/mail/status') {
    const { handleMailStatus } = await import('@modules/doc');
    await handleMailStatus(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/mail/config') {
    const { handleMailConfig } = await import('@modules/doc');
    await handleMailConfig(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/mail/config') {
    const { handleMailConfigRead } = await import('@modules/doc');
    await handleMailConfigRead(req, res);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/mail/config') {
    const { handleMailConfigDelete } = await import('@modules/doc');
    await handleMailConfigDelete(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/mail/send') {
    const { handleMailSend } = await import('@modules/doc');
    await handleMailSend(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/mail/inbox')) {
    const { handleMailInbox } = await import('@modules/doc');
    await handleMailInbox(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/mail/search')) {
    const { handleMailSearch } = await import('@modules/doc');
    await handleMailSearch(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/mail/sent')) {
    const { handleMailSent } = await import('@modules/doc');
    await handleMailSent(req, res);
    return true;
  }
  if (
    method === 'PATCH' &&
    url.startsWith('/v1/mail/') &&
    url.endsWith('/read')
  ) {
    const { handleMailPatchRead } = await import('@modules/doc');
    await handleMailPatchRead(req, res);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.startsWith('/v1/mail/') &&
    url !== '/v1/mail/config'
  ) {
    const { handleMailDelete } = await import('@modules/doc');
    await handleMailDelete(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/mail/refresh') {
    const { handleMailRefresh } = await import('@modules/doc');
    await handleMailRefresh(req, res);
    return true;
  }
  return false;
}

/** T3（2026-11-17）：calendar 模块 API（原样搬出；精确匹配在前、带参在后）。 */
async function dispatchCalendarRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  // 精确匹配在前，避免被 startsWith 误匹配
  if (method === 'GET' && url === '/v1/calendar/status') {
    const { handleCalendarStatus } = await import('@modules/doc');
    await handleCalendarStatus(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/calendar/events') {
    const { handleCalendarList } = await import('@modules/doc');
    await handleCalendarList(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/calendar/events') {
    const { handleCalendarAdd } = await import('@modules/doc');
    await handleCalendarAdd(req, res);
    return true;
  }
  // 新端点：状态更新和超时检测（必须在泛匹配 /v1/calendar/events/ 之前）
  if (method === 'POST' && url === '/v1/calendar/events/batch-status') {
    const { handleCalendarBatchStatus } = await import('@modules/doc');
    await handleCalendarBatchStatus(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/calendar/overdue-check') {
    const { handleCalendarOverdueCheck } = await import('@modules/doc');
    await handleCalendarOverdueCheck(req, res);
    return true;
  }
  if (
    method === 'PATCH' &&
    url.match(/^\/v1\/calendar\/events\/(.+)\/status$/)
  ) {
    const { handleCalendarUpdateStatus } = await import('@modules/doc');
    await handleCalendarUpdateStatus(req, res);
    return true;
  }
  // 带参数匹配在后（export/:id 在 events/:id 之前避免 export 被 events 匹配）
  if (method === 'GET' && url.startsWith('/v1/calendar/export/')) {
    const { handleCalendarExport } = await import('@modules/doc');
    await handleCalendarExport(req, res);
    return true;
  }
  if (method === 'PUT' && url.startsWith('/v1/calendar/events/')) {
    const { handleCalendarUpdate } = await import('@modules/doc');
    await handleCalendarUpdate(req, res);
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/calendar/events/')) {
    const { handleCalendarDelete } = await import('@modules/doc');
    await handleCalendarDelete(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/calendar/merged')) {
    const { handleCalendarMerged } = await import('@modules/doc');
    await handleCalendarMerged(req, res);
    return true;
  }
  return false;
}
