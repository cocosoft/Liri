import { createOAuthProviderStore } from '@openliri/infra/oauth';
import { AppError } from '@openliri/infra/error';
import { sendError } from '../handler-utils';
import { readRequestBody } from '../handler-utils';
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

  // ---- Office / doc / mail / calendar 模块 API（2026-12-27 P1-2 切片 12：经入口层门面） ----
  if (await getCoreAPI().dispatchOfficeRoutes(method, url, req, res))
    return true;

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
    await handleListOAuthProviders(req, res);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/oauth\/providers\/(.+)$/)) {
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
 * OAuth 管理 API（M3，方向① 运维入口）
 * GET  /v1/oauth/providers        — 只读列出 provider 配置（clientSecret 脱敏）
 * PUT  /v1/oauth/providers/:id    — 运维更新 provider（clientSecret AES-256-GCM 加密落盘）
 */

const providerStore = createOAuthProviderStore();

/**
 * 列出 OAuth Provider 配置 GET /v1/oauth/providers
 * clientSecret 不返回明文（hasClientSecret 标记是否存在）
 */
export async function handleListOAuthProviders(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const providers = providerStore.listProviders();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(providers));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 更新 OAuth Provider 配置 PUT /v1/oauth/providers/{providerId}
 * body: { clientId?, clientSecret?, redirectUri?, scopes?, enabled? }
 * 仅支持 configured 来源；env provider 由环境变量只读管理
 */
export async function handleUpdateOAuthProvider(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  providerId: string
): Promise<void> {
  let parsed: unknown;
  try {
    const body = await readRequestBody(req);
    parsed = JSON.parse(body);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid JSON body' } }));
    return;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ error: { message: 'Request body must be an object' } })
    );
    return;
  }

  try {
    const { clientId, clientSecret, redirectUri, scopes, enabled } =
      parsed as Record<string, unknown>;
    const updated = providerStore.updateProvider(providerId, {
      clientId: clientId as string | undefined,
      clientSecret: clientSecret as string | undefined,
      redirectUri: redirectUri as string | undefined,
      scopes: scopes as string[] | undefined,
      enabled: enabled as boolean | undefined,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    if (
      err instanceof AppError &&
      (err.code === 'OAUTH_PROVIDER_UPDATE_INVALID' ||
        err.code === 'OAUTH_PROVIDER_ENV_READONLY')
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: err.message, code: err.code } })
      );
      return;
    }
    sendError(res, err);
  }
}
