/**
 * voice-handlers.ts — 语音相关 HTTP handler
 *
 * 从 LocalHTTPService.ts 提取的内联语音处理器，
 * 包含 STT 转写、TTS 合成、语音会话管理等。
 */

import http from 'http';
import { randomUUID } from 'crypto';
import {
  sendApiError,
  sendError,
  readRequestBody,
  readRawBody,
} from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { configManager } from '@openliri/infra/config';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import type { VoiceSessionInfo } from './voiceHandlersSupport';
import {
  MAX_VOICE_SESSIONS,
  pruneExpiredVoiceSessions,
  rejectIfVoiceDisabled,
  voiceSessions,
} from './voiceHandlersSupport';
export { MAX_VOICE_SESSIONS } from './voiceHandlersSupport';
export {
  handleBindPersona,
  handleCreatePersona,
  handleDeletePersona,
  handleGetDefaultPersona,
  handleGetPersona,
  handleListPersonaBindings,
  handleListPersonas,
  handleSetDefaultPersona,
  handleSTTTranscribe,
  handleTTSHealth,
  handleTTSStop,
  handleTTSSynthesize,
  handleTTSSynthesizeAlias,
  handleUnbindPersona,
  handleUpdatePersona,
} from './voiceHandlersSupport';

const logger = getLogger('http:voice');

/**
 * 处理获取语音设置请求 GET /v1/voice/settings
 *
 * Phase 2.3: 主存储从 VoiceService 迁移到 ConfigManager (settings.voice)。
 *   read: ConfigManager → VoiceService 回退
 */
export async function handleGetVoiceSettings(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 优先从 ConfigManager 读取
    const voiceSettings = configManager.getConfigValue('settings.voice') as
      | Record<string, unknown>
      | undefined;
    if (voiceSettings && voiceSettings.config) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(voiceSettings));
      return;
    }

    // 回退到默认 VoiceService 单例（兼容旧数据，避免临时实例与运行时割裂）
    const voiceModule = await import('@openliri/service/services/voice');
    const voiceService = voiceModule.default;
    const config = voiceService.getConfig();

    const defaultSettings = {
      config: {
        provider: 'default',
        inputDeviceId: undefined,
        outputDeviceId: undefined,
        wakeWordEnabled: false,
        wakeWord: '你好',
        autoPlayTTS: true,
        voiceId: 'zh-CN-XiaoxiaoNeural',
        inputLanguage: config.language || 'zh-CN',
        outputLanguage: config.language || 'zh-CN',
        sttProviderId: config.sttProvider || 'local',
      },
      wakeWords: [],
      hotkeys: {},
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(defaultSettings));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'get_settings' });
    sendError(res, err);
  }
}

/**
 * 处理更新语音设置请求 PUT /v1/voice/settings
 *
 * Phase 2.3: 主存储为 ConfigManager (settings.voice)，
 *   同时同步到 VoiceService 以保持运行时兼容。
 */
export async function handleUpdateVoiceSettings(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const settings = JSON.parse(body);

    // 主存储: ConfigManager
    configManager.setConfigValue('settings.voice', settings);

    // 同步到默认 VoiceService 单例（保持运行时兼容，避免更新一次性实例丢失）
    const voiceModule = await import('@openliri/service/services/voice');
    const voiceService = voiceModule.default;
    voiceService.updateConfig({
      language:
        settings.config?.inputLanguage || settings.config?.outputLanguage,
      sttProvider: settings.config?.sttProviderId,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        value: settings,
        config: settings.config,
      })
    );
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'update_settings' });
    sendError(res, err);
  }
}

/**
 * 处理开始语音会话请求 POST /v1/voice/session/start
 */
export async function handleStartVoiceSession(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    pruneExpiredVoiceSessions();
    if (voiceSessions.size >= MAX_VOICE_SESSIONS) {
      logger.warn('语音会话数量已达上限，拒绝新建', {
        activeCount: voiceSessions.size,
        limit: MAX_VOICE_SESSIONS,
      });
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: '语音会话数量已达上限，请稍后重试' },
        })
      );
      return;
    }

    const session: VoiceSessionInfo = {
      id: `voice-${Date.now()}-${randomUUID()}`,
      startedAt: Date.now(),
      endedAt: null,
      duration: null,
      transcript: '',
      responseAudioUrl: null,
      status: 'active',
    };
    voiceSessions.set(session.id, session);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(session));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'start_session' });
    sendError(res, err);
  }
}

/**
 * 处理结束语音会话请求 POST /v1/voice/session/:id/end
 */
export async function handleEndVoiceSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const session = voiceSessions.get(sessionId);
    if (!session) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `会话 ${sessionId} 不存在` } })
      );
      return;
    }

    session.endedAt = Date.now();
    session.duration = session.endedAt - session.startedAt;
    session.status = 'completed';
    voiceSessions.set(sessionId, session);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(session));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'end_session',
      context: { sessionId },
    });
    sendError(res, err);
  }
}

/**
 * 处理列出语音会话请求 GET /v1/voice/sessions
 */
export async function handleListVoiceSessions(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    pruneExpiredVoiceSessions();
    const sessions = Array.from(voiceSessions.values()).sort(
      (a, b) => b.startedAt - a.startedAt
    );

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ sessions, total: sessions.length }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'list_sessions' });
    sendError(res, err);
  }
}

/**
 * 处理获取语音会话详情请求 GET /v1/voice/session/:id
 */
export async function handleGetVoiceSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    pruneExpiredVoiceSessions();
    const session = voiceSessions.get(sessionId);
    if (!session) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `会话 ${sessionId} 不存在` } })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(session));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'get_session',
      context: { sessionId },
    });
    sendError(res, err);
  }
}

/**
 * 处理上传音频请求 POST /v1/voice/upload
 */
export async function handleVoiceUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 桩接口不再伪造成功；真实上传转写实现前明确 501。
    sendApiError(res, {
      status: 501,
      code: 'not_implemented',
      message: 'Audio upload not implemented; use /v1/voice/transcribe',
    });
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'upload_audio' });
    sendError(res, err);
  }
}

/**
 * 处理获取音频流请求 GET /v1/voice/stream/:id
 */
export async function handleVoiceStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _sessionId: string
): Promise<void> {
  try {
    // 2026-12-12（P2 剩余批次）：原实现回 `200 { error }` —— 语义错误（未实现应 501），
    // 且客户端 `getAudioStream` 按 blob 处理，会把这段 JSON 当音频。
    sendApiError(res, {
      status: 501,
      code: 'not_implemented',
      message: 'Audio streaming not implemented',
    });
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'stream_audio' });
    sendError(res, err);
  }
}

/**
 * 处理列出语音提供商请求 GET /v1/voice/providers
 * 从 STTRegistry 动态获取已注册的 STT 提供者列表
 */
export async function handleListVoiceProviders(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    if (rejectIfVoiceDisabled(res)) return;
    const { STTRegistry } =
      await import('@openliri/service/services/voice/services/sttRegistry');
    const { isCloudSttExplicitlyEnabled } =
      await import('@openliri/service/services/voice/services/sttBootstrap');

    // 自动注册默认 STT 提供者（如尚未注册）：统一走 registerDefaults，
    // 与 `/v1/voice/transcribe` / voice_input 同源；云端/流式仍受 LIRI_ALLOW_CLOUD_STT 隐私门约束。
    if (STTRegistry.getAllProviders().length === 0) {
      const openAIApiKey = configManager.env('OPENAI_API_KEY') || undefined;
      await STTRegistry.registerDefaults({
        apiKey: openAIApiKey,
        allowCloudSTT: isCloudSttExplicitlyEnabled(),
      });
    }

    const providerIds = STTRegistry.getProviderIds();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(providerIds));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'list_providers' });
    sendError(res, err);
  }
}

/**
 * 处理语音子系统健康检查 GET /v1/voice/health
 * 返回 TTS/STT 提供者数量与可用状态，供前端 checkTTSHealth 使用。
 */
export async function handleVoiceHealth(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSRegistry } =
      await import('@openliri/service/services/voice/services/ttsProvider');
    const { STTRegistry } =
      await import('@openliri/service/services/voice/services/sttRegistry');

    const ttsProviders = TTSRegistry.getProviderNames();
    const sttProviders = STTRegistry.getProviderIds();
    // TTS 真实探测：Provider 如果实现 isAvailable 则询问，否则视为已配置可用
    let ttsAvailable = false;
    for (const name of ttsProviders) {
      const provider = TTSRegistry.getProvider(name);
      try {
        const ok = provider?.isAvailable
          ? await provider.isAvailable()
          : Boolean(provider);
        if (ok) {
          ttsAvailable = true;
          break;
        }
      } catch (probeErr) {
        void handleError(probeErr, {
          module: 'http:voice',
          action: 'health_tts_probe',
          context: { provider: name },
        });
      }
    }
    // 2026-12-16：STT 可用性必须探测 Provider 真实可用性（不能只数注册数量，
    // 否则 local/sensevoice 已注册但依赖未安装时健康检查误报 available:true）。
    let sttAvailable = false;
    try {
      sttAvailable = await STTRegistry.hasAvailableProvider();
    } catch (probeErr) {
      void handleError(probeErr, {
        module: 'http:voice',
        action: 'health_stt_probe',
      });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        tts: {
          available: ttsAvailable,
          providers: ttsProviders,
        },
        stt: {
          available: sttAvailable,
          providers: sttProviders,
        },
      })
    );
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'health' });
    sendError(res, err);
  }
}

/**
 * 处理列出语音列表请求 GET /v1/voice/voices
 *
 * 支持查询参数：
 *   - provider: 指定 TTS 提供者名称（可选，默认使用默认提供者）
 */
export async function handleListVoices(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    if (rejectIfVoiceDisabled(res)) return;
    const { TTSRegistry, EdgeTTSProvider } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    if (TTSRegistry.getProviderNames().length === 0) {
      TTSRegistry.register(new EdgeTTSProvider(), true);
    }

    // 解析 provider 查询参数
    const queryStr = req.url?.includes('?')
      ? new URL(req.url, LOCAL_REQUEST_BASE_URL).searchParams
      : null;
    const providerName = queryStr?.get('provider') || undefined;

    const ttsProvider = TTSRegistry.getProvider(providerName);
    const voices = ttsProvider ? ttsProvider.getVoices() : [];

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(voices));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'list_voices' });
    sendError(res, err);
  }
}

/**
 * 处理测试唤醒词请求 POST /v1/voice/wakeword/:id/test
 *
 * 使用请求体中的音频数据，通过 STT + detectWakeWord 检测指定唤醒词
 */
export async function handleTestWakeWord(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  wakeWordId: string
): Promise<void> {
  try {
    const audioBuffer = await readRawBody(req);

    if (!audioBuffer || audioBuffer.length < 100) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detected: false, reason: '音频数据不足' }));
      return;
    }

    const { STTRegistry } =
      await import('@openliri/service/services/voice/services/sttRegistry');
    const { detectWakeWord } =
      await import('@openliri/service/voice/VoiceWakeManager');

    // 使用该唤醒词作为 keyterms 进行 STT 转写
    const result = await STTRegistry.transcribe(audioBuffer, {
      keyterms: [wakeWordId],
    });

    // 文本级唤醒词检测
    const detection = await detectWakeWord(result.text ?? '', [wakeWordId]);

    logger.info('唤醒词测试完成', {
      wakeWordId,
      transcript: result.text?.slice(0, 80),
      detected: detection.detected,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        detected: detection.detected,
        matchedTrigger: detection.matchedTrigger,
        transcript: result.text?.slice(0, 200),
        confidence: result.confidence,
      })
    );
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'test_wakeword' });
    sendError(res, err);
  }
}

/**
 * 处理启动唤醒监听请求 POST /v1/voice/wake/start
 */
export async function handleWakeStart(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // P0 止血：唤醒音频源尚未接入（前端 feedWakeAudio / /wake upgrade 未闭环），
    // 不得返回 listening 造成假可用；Phase 1 接入后再恢复。
    sendApiError(res, {
      status: 501,
      code: 'not_implemented',
      message:
        '唤醒音频源尚未接入，暂不可启动监听。当前仅支持查看唤醒状态（wakeStatus）。',
    });
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'wake_start' });
    sendError(res, err);
  }
}

/**
 * 处理停止唤醒监听请求 POST /v1/voice/wake/stop
 */
export async function handleWakeStop(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { stopWakeListening } =
      await import('@openliri/service/voice/VoiceWakeManager');
    await stopWakeListening();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, status: 'idle' }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'wake_stop' });
    sendError(res, err);
  }
}

/**
 * 处理查询唤醒监听状态请求 GET /v1/voice/wake/status
 */
export async function handleWakeStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { isWakeListening, loadVoiceWakeConfig } =
      await import('@openliri/service/voice/VoiceWakeManager');
    const config = await loadVoiceWakeConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        listening: isWakeListening(),
        triggers: config.triggers,
      })
    );
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'wake_status' });
    sendError(res, err);
  }
}

// ═════════════════════════════════════════════════════════════════
// TTS Provider 管理
// ═════════════════════════════════════════════════════════════════

/**
 * 处理列出 TTS 提供者列表 GET /v1/tts/providers
 *
 * 返回所有已注册 TTS 提供者的名称和其支持的音频格式。
 */
export async function handleListTTSProviders(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSRegistry, EdgeTTSProvider } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    if (TTSRegistry.getProviderNames().length === 0) {
      TTSRegistry.register(new EdgeTTSProvider(), true);
    }

    const providers = TTSRegistry.getProvidersInfo();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(providers));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'list_tts_providers',
    });
    sendError(res, err);
  }
}

/** Provider 可经 HTTP 更新的配置字段白名单（禁止 URL/可执行路径等越权字段） */
const TTS_PROVIDER_CONFIG_WHITELIST: Record<string, readonly string[]> = {
  edge: ['voice', 'rate', 'pitch'],
  openai: ['apiKey', 'model', 'format'],
  piper: ['defaultVoice', 'defaultSpeed', 'timeoutMs'],
  command: [],
};

/**
 * 处理保存 TTS 提供者配置 POST /v1/tts/providers/:name/config
 */
export async function handleSaveProviderConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  providerName: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const rawConfig = JSON.parse(body);

    const { TTSRegistry } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    const provider = TTSRegistry.getProvider(providerName);
    if (!provider) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `Provider "${providerName}" 未注册` },
        })
      );
      return;
    }

    if (
      !rawConfig ||
      typeof rawConfig !== 'object' ||
      Array.isArray(rawConfig)
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '配置必须是 JSON 对象' } }));
      return;
    }

    const normalizedName = providerName.toLowerCase().replace(/tts$/, '');
    const allowedFields = TTS_PROVIDER_CONFIG_WHITELIST[normalizedName] ?? [];
    const disallowedFields = Object.keys(rawConfig).filter(
      (key) => !allowedFields.includes(key)
    );
    if (disallowedFields.length > 0) {
      logger.warn('拒绝更新 TTS Provider 非白名单配置字段', {
        provider: providerName,
        disallowedFields,
      });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `不支持的配置字段: ${disallowedFields.join(', ')}`,
          },
        })
      );
      return;
    }

    const config: Record<string, unknown> = {};
    for (const key of allowedFields) {
      if (key in rawConfig) config[key] = rawConfig[key];
    }

    // 如果 provider 有 updateConfig 方法，调用之
    if (
      typeof (provider as unknown as Record<string, unknown>).updateConfig ===
      'function'
    ) {
      (
        provider as unknown as Record<
          string,
          (config: Record<string, unknown>) => void
        >
      ).updateConfig(config);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'save_provider_config',
    });
    sendError(res, err);
  }
}

// ═════════════════════════════════════════════════════════════════
// TTS Persona CRUD
