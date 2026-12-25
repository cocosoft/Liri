/**
 * voice-routes.ts — 语音/TTS 能力域路由分发
 *
 * 由 task-agent-routes 抽离，保持原有匹配顺序与 handler 调用语义不变。
 * 组合根仍按顺序调用 dispatchVoiceRoutes → dispatchTtsRoutes。
 */
import type http from 'http';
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

/** ---- Voice ---- */
export async function dispatchVoiceRoutes(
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
export async function dispatchTtsRoutes(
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
