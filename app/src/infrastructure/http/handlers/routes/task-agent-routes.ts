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
 * task-agent-routes.ts — dispatchTaskAgentRoutes
 *
 * 由 route-table.ts 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 * 保持与拆分前完全一致的匹配顺序与 handler 调用。
 *
 * P3-2（2026-11-16）：按领域再拆为四个同文件私有分发（任务登记 / Agent / Voice /
 * TTS），主函数只按原顺序串接 —— 分段顺序即语义（先匹配先赢），清单守卫见
 * `tests/http/taskAgentRoutesInventory.test.ts`。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import {
  handleCancelTask,
  handleListTasks,
  handleRemoveTask,
} from '../task-handlers';
import {
  handleExecuteAgentTask,
  handleGetAgentProgress,
  handleListAgentTasks,
} from '../agent1-handlers';
import {
  handleAgentTaskChat,
  handleCancelAgentTask,
  handleDeleteAgentTask,
  handleGetAgentTaskAudit,
  handleGetAgentTaskLogs,
  handleGetAgentTaskOutput,
  handleGetAgentTaskState,
  handleRecoverAgentTask,
  handleUpdateAgentTask,
} from '../agent2-handlers';
import {
  handleBindPersona,
  handleCreatePersona,
  handleDeletePersona,
  handleEndVoiceSession,
  handleGetDefaultPersona,
  handleGetPersona,
  handleGetVoiceSession,
  handleGetVoiceSettings,
  handleListPersonaBindings,
  handleListPersonas,
  handleListTTSProviders,
  handleListVoiceProviders,
  handleListVoiceSessions,
  handleListVoices,
  handleSTTTranscribe,
  handleSaveProviderConfig,
  handleSetDefaultPersona,
  handleStartVoiceSession,
  handleTTSHealth,
  handleTTSStop,
  handleTTSSynthesize,
  handleTTSSynthesizeAlias,
  handleTestWakeWord,
  handleUnbindPersona,
  handleUpdatePersona,
  handleUpdateVoiceSettings,
  handleVoiceHealth,
  handleVoiceStream,
  handleVoiceUpload,
  handleWakeStart,
  handleWakeStatus,
  handleWakeStop,
} from '../voice-handlers';

/**
 * dispatchTaskAgentRoutes — task-agent-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchTaskAgentRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (await dispatchTaskRegistryRoutes(method, url, req, res)) return true;
  if (await dispatchAgentRoutes(method, url, req, res, handlerCtx)) return true;
  if (await dispatchVoiceRoutes(method, url, req, res)) return true;
  if (await dispatchTtsRoutes(method, url, req, res)) return true;
  return false;
}

/** ---- Tasks (长程任务中心) ---- */
async function dispatchTaskRegistryRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  // BUG-1/2 修复：/v1/tasks 命名空间归项目任务（TaskStore，见 workspace-routes）。
  // TaskRegistry（长程任务中心）统一迁移到 /v1/task-registry/* 前缀，避免抢占
  // 项目任务的列表/删除路由（此前分发顺序在前导致项目任务列表恒空、删除失效）。
  if (method === 'GET' && url === '/v1/task-registry/tasks') {
    await handleListTasks(req, res);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/task-registry\/tasks\/(.+)\/cancel$/)
  ) {
    await handleCancelTask(
      req,
      res,
      url.match(/^\/v1\/task-registry\/tasks\/(.+)\/cancel$/)![1]
    );
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/task-registry\/tasks\/(.+)$/)) {
    await handleRemoveTask(
      req,
      res,
      url.match(/^\/v1\/task-registry\/tasks\/(.+)$/)![1]
    );
    return true;
  }
  return false;
}

/** ---- Agent ---- */
async function dispatchAgentRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  if (
    method === 'GET' &&
    (url === '/v1/agents/tasks' || url === '/v1/agents/tasks/history')
  ) {
    await handleListAgentTasks(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'POST' &&
    (url === '/v1/agents/tasks' || url === '/v1/agents/tasks/execute')
  ) {
    await handleExecuteAgentTask(handlerCtx, req, res);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/agents\/tasks\/([^/]+)$/)) {
    await handleUpdateAgentTask(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/agents\/tasks\/([^/]+)$/)) {
    await handleDeleteAgentTask(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/agents\/tasks\/([^/]+)$/)) {
    await handleGetAgentProgress(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/agents\/tasks\/(.+)\/state$/)) {
    await handleGetAgentTaskState(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/state$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/agents\/tasks\/(.+)\/audit$/)) {
    await handleGetAgentTaskAudit(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/audit$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/agents\/tasks\/(.+)\/logs$/)) {
    await handleGetAgentTaskLogs(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/logs$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/agents\/tasks\/(.+)\/output$/)) {
    await handleGetAgentTaskOutput(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/output$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/agents\/tasks\/(.+)\/recover$/)) {
    await handleRecoverAgentTask(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/recover$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/agents\/tasks\/(.+)\/chat$/)) {
    await handleAgentTaskChat(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/chat$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/agents\/tasks\/(.+)\/cancel$/)) {
    await handleCancelAgentTask(
      handlerCtx,
      req,
      res,
      url.match(/^\/v1\/agents\/tasks\/(.+)\/cancel$/)![1]
    );
    return true;
  }
  return false;
}

/** ---- Voice ---- */
async function dispatchVoiceRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'POST' && url === '/v1/voice/transcribe') {
    await handleSTTTranscribe(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/voice/settings') {
    await handleGetVoiceSettings(req, res);
    return true;
  }
  if (method === 'PUT' && url === '/v1/voice/settings') {
    await handleUpdateVoiceSettings(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/voice/session/start') {
    await handleStartVoiceSession(req, res);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/voice\/session\/(.+)\/end$/)) {
    await handleEndVoiceSession(
      req,
      res,
      url.match(/^\/v1\/voice\/session\/(.+)\/end$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url === '/v1/voice/sessions') {
    await handleListVoiceSessions(req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/voice\/session\/(.+)$/)) {
    await handleGetVoiceSession(
      req,
      res,
      url.match(/^\/v1\/voice\/session\/(.+)$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url === '/v1/voice/upload') {
    await handleVoiceUpload(req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/voice\/stream\/(.+)$/)) {
    await handleVoiceStream(
      req,
      res,
      url.match(/^\/v1\/voice\/stream\/(.+)$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url === '/v1/voice/tts') {
    await handleTTSSynthesize(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/voice/providers') {
    await handleListVoiceProviders(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/voice/health') {
    await handleVoiceHealth(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/voice/voices') {
    await handleListVoices(req, res);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/voice\/wakeword\/(.+)\/test$/)) {
    await handleTestWakeWord(
      req,
      res,
      url.match(/^\/v1\/voice\/wakeword\/(.+)\/test$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url === '/v1/voice/wake/start') {
    await handleWakeStart(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/voice/wake/stop') {
    await handleWakeStop(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/voice/wake/status') {
    await handleWakeStatus(req, res);
    return true;
  }
  return false;
}

/** ---- TTS Providers / Personas / Additional Endpoints ---- */
async function dispatchTtsRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  // ---- TTS Providers ----
  if (method === 'GET' && url === '/v1/tts/providers') {
    await handleListTTSProviders(req, res);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/tts\/providers\/([^/]+)\/config$/)
  ) {
    await handleSaveProviderConfig(
      req,
      res,
      url.match(/^\/v1\/tts\/providers\/([^/]+)\/config$/)![1]
    );
    return true;
  }

  // ---- TTS Personas ----
  if (method === 'GET' && url === '/v1/tts/personas') {
    await handleListPersonas(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/tts/personas') {
    await handleCreatePersona(req, res);
    return true;
  }

  // 特定路径必须在泛匹配 /v1/tts/personas/([^/]+) 之前检查，避免被泛匹配拦截
  if (method === 'GET' && url === '/v1/tts/personas/default') {
    await handleGetDefaultPersona(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/tts/personas/bindings') {
    await handleListPersonaBindings(req, res);
    return true;
  }

  if (method === 'GET' && url.match(/^\/v1\/tts\/personas\/([^/]+)$/)) {
    await handleGetPersona(
      req,
      res,
      url.match(/^\/v1\/tts\/personas\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/tts\/personas\/([^/]+)$/)) {
    await handleUpdatePersona(
      req,
      res,
      url.match(/^\/v1\/tts\/personas\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/tts\/personas\/([^/]+)$/)) {
    await handleDeletePersona(
      req,
      res,
      url.match(/^\/v1\/tts\/personas\/([^/]+)$/)![1]
    );
    return true;
  }

  // ---- TTS Additional Endpoints ----
  if (method === 'POST' && url === '/v1/tts/synthesize') {
    await handleTTSSynthesizeAlias(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/tts/stop') {
    await handleTTSStop(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/tts/health') {
    await handleTTSHealth(req, res);
    return true;
  }
  if (
    method === 'PUT' &&
    url.match(/^\/v1\/tts\/personas\/([^/]+)\/default$/)
  ) {
    await handleSetDefaultPersona(
      req,
      res,
      url.match(/^\/v1\/tts\/personas\/([^/]+)\/default$/)![1]
    );
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/tts\/personas\/([^/]+)\/bind$/)) {
    await handleBindPersona(
      req,
      res,
      url.match(/^\/v1\/tts\/personas\/([^/]+)\/bind$/)![1]
    );
    return true;
  }
  if (
    method === 'DELETE' &&
    url.match(/^\/v1\/tts\/personas\/([^/]+)\/bind$/)
  ) {
    await handleUnbindPersona(
      req,
      res,
      url.match(/^\/v1\/tts\/personas\/([^/]+)\/bind$/)![1]
    );
    return true;
  }
  return false;
}
