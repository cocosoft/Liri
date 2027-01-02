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
  parseMultipartBody,
} from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';

const logger = getLogger('http:voice');

function isVoiceDisabled(): boolean {
  try {
    return configManager.getGlobalConfig().voiceEnabled === false;
  } catch {
    // @ignore-catch — 配置不可读时默认未禁用语音
    return false;
  }
}

/** 显式禁用语音时统一 403，未配置/undefined 保持兼容放行 */
function rejectIfVoiceDisabled(res: http.ServerResponse): boolean {
  if (!isVoiceDisabled()) return false;
  sendApiError(res, {
    status: 403,
    code: 'voice_disabled',
    message: '语音模式已禁用，请先执行 /voice enable',
  });
  return true;
}

/** TTS Provider 持久化配置 key（ConfigManager settings.tts.providerConfigs） */
const TTS_PROVIDER_CONFIGS_KEY = 'settings.tts.providerConfigs';

/** 读取持久化的 TTS Provider 配置（容错非对象/读取失败） */
function readPersistedTTSProviderConfigs(): Record<
  string,
  Record<string, unknown>
> {
  try {
    const raw = configManager.getConfigValue(TTS_PROVIDER_CONFIGS_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const result: Record<string, Record<string, unknown>> = {};
    for (const [name, value] of Object.entries(
      raw as Record<string, unknown>
    )) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        result[name] = value as Record<string, unknown>;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** 返回给前端的 Provider 配置（openai 去除 apiKey 密钥） */
function sanitizeProviderConfigForClient(
  providerName: string,
  config: Record<string, unknown>
): Record<string, unknown> {
  const copy = { ...config };
  if (providerName.toLowerCase().replace(/tts$/, '') === 'openai') {
    delete copy.apiKey;
  }
  return copy;
}

/** 将持久化配置应用到已注册 Provider（重启后懒注册场景恢复运行时配置） */
async function applyPersistedTTSProviderConfigs(): Promise<
  Record<string, Record<string, unknown>>
> {
  const persisted = readPersistedTTSProviderConfigs();
  if (Object.keys(persisted).length === 0) return persisted;
  const { TTSRegistry } =
    await import('@openliri/service/services/voice/services/ttsProvider');
  for (const [name, config] of Object.entries(persisted)) {
    const provider = TTSRegistry.getProvider(name);
    const updateConfig =
      provider &&
      (
        provider as unknown as {
          updateConfig?: (value: Record<string, unknown>) => void;
        }
      ).updateConfig;
    if (typeof updateConfig !== 'function') continue;
    try {
      updateConfig.call(provider, config);
    } catch (err) {
      logger.warn('应用 TTS Provider 持久化配置失败', {
        provider: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return persisted;
}

/**
 * 空注册表时懒注册默认 STT Provider（与 transcribe / providers 入口同源，
 * 云端注册受 LIRI_ALLOW_CLOUD_STT 隐私门约束）。
 */
async function ensureDefaultSTTProvidersRegistered(): Promise<void> {
  const { STTRegistry } =
    await import('@openliri/service/services/voice/services/sttRegistry');
  if (STTRegistry.getAllProviders().length > 0) return;

  const { isCloudSttExplicitlyEnabled } =
    await import('@openliri/service/services/voice/services/sttBootstrap');
  const openAIApiKey =
    getRuntimeConfig<string>('ai.openai.apiKey') || undefined;
  await STTRegistry.registerDefaults({
    apiKey: openAIApiKey,
    allowCloudSTT: isCloudSttExplicitlyEnabled(),
  });
}

interface PersonaPayload {
  name?: string;
  description?: string;
  provider?: string;
  voice?: string;
  speed?: number;
  language?: string;
  format?: string;
}

const PERSONA_FIELDS = [
  'name',
  'description',
  'provider',
  'voice',
  'speed',
  'language',
  'format',
] as const;

/** 解析并校验请求体必须为 JSON 对象 */
function parseJsonObjectBody(
  body: string
):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, message: '请求体不是合法 JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: '请求体必须是 JSON 对象' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** 校验人设字段（仅白名单字段，忽略 id/未知字段，防止覆盖内部字段或写入脏数据） */
function validatePersonaPayload(
  payload: Record<string, unknown>,
  requireAllRequired: boolean
): { ok: true; value: PersonaPayload } | { ok: false; message: string } {
  const value: PersonaPayload = {};
  const record = value as Record<string, unknown>;
  for (const field of PERSONA_FIELDS) {
    if (!(field in payload) || payload[field] === undefined) continue;
    const raw = payload[field];
    if (field === 'speed') {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
        return { ok: false, message: 'speed 必须为有限正数' };
      }
      record[field] = raw;
      continue;
    }
    if (typeof raw !== 'string') {
      return { ok: false, message: `${field} 必须为字符串` };
    }
    if (
      field !== 'description' &&
      field !== 'format' &&
      raw.trim().length === 0
    ) {
      return { ok: false, message: `${field} 不能为空字符串` };
    }
    record[field] = raw;
  }
  if (requireAllRequired) {
    for (const field of [
      'name',
      'provider',
      'voice',
      'speed',
      'language',
    ] as const) {
      if (record[field] === undefined) {
        return { ok: false, message: `缺少必填字段: ${field}` };
      }
    }
  } else if (Object.keys(record).length === 0) {
    return { ok: false, message: '至少提供一个可更新字段' };
  }
  return { ok: true, value };
}

// ========== 语音会话内存存储 ==========

/** 语音会话信息 */
interface VoiceSessionInfo {
  id: string;
  startedAt: number;
  endedAt: number | null;
  duration: number | null;
  transcript: string;
  responseAudioUrl: string | null;
  status: 'active' | 'completed' | 'failed';
}

/** 语音会话内存存储（进程级，服务重启后重置） */
const voiceSessions = new Map<string, VoiceSessionInfo>();

/** 最大语音会话数（防止内存无限增长） */
export const MAX_VOICE_SESSIONS = 100;
/** 已结束/超时会话保留 TTL */
const VOICE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function pruneExpiredVoiceSessions(now: number = Date.now()): void {
  for (const [id, session] of voiceSessions) {
    const lastAt = session.endedAt ?? session.startedAt;
    if (now - lastAt > VOICE_SESSION_TTL_MS) {
      voiceSessions.delete(id);
    }
  }
}

// ========== STT / Voice Handlers ==========

/**
 * 处理语音转文字请求 POST /v1/voice/transcribe
 *
 * 同时支持：
 * - JSON + base64（Content-Type: application/json）：{ audioData (base64), ... }
 * - multipart/form-data（Content-Type: multipart/form-data）：audio 文件 + 文本字段
 */
export async function handleSTTTranscribe(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    if (rejectIfVoiceDisabled(res)) return;
    const contentType = req.headers['content-type'] || '';
    const isMultipart = contentType.startsWith('multipart/form-data');

    let audioBuffer: Buffer;
    let providerId: string | undefined;
    let language: string | undefined;
    let keyterms: string[] | undefined;

    if (isMultipart) {
      // L4/L5: 二进制传输模式 — 解析 multipart/form-data
      const rawBody = await readRawBody(req);
      const parts = parseMultipartBody(rawBody, contentType);

      const audioPart = parts.find((p) => p.name === 'audio');
      if (!audioPart || !Buffer.isBuffer(audioPart.data)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '缺少 audio 文件字段' } }));
        return;
      }
      audioBuffer = audioPart.data;

      const providerField = parts.find((p) => p.name === 'providerId');
      if (providerField && typeof providerField.data === 'string') {
        providerId = providerField.data;
      }

      const langField = parts.find((p) => p.name === 'language');
      if (langField && typeof langField.data === 'string') {
        language = langField.data;
      }

      const keytermsField = parts.find((p) => p.name === 'keyterms');
      if (keytermsField && typeof keytermsField.data === 'string') {
        try {
          keyterms = JSON.parse(keytermsField.data);
        } catch (_err) {
          // @ignore-catch — 关键词字段非 JSON 时按纯文本处理
          keyterms = [keytermsField.data];
        }
      }
    } else {
      // 兼容模式：JSON + base64
      const body = await readRequestBody(req);
      const badJson = (message: string) => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message } }));
      };
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(body);
      } catch {
        badJson('请求体不是合法 JSON');
        return;
      }
      if (
        !parsedRaw ||
        typeof parsedRaw !== 'object' ||
        Array.isArray(parsedRaw)
      ) {
        badJson('请求体必须是 JSON 对象');
        return;
      }
      const parsed = parsedRaw as Record<string, unknown>;
      if (typeof parsed.audioData !== 'string' || !parsed.audioData) {
        badJson('audioData 是必需的（base64 编码的音频数据）');
        return;
      }
      if (
        parsed.providerId !== undefined &&
        typeof parsed.providerId !== 'string'
      ) {
        badJson('providerId 必须是字符串');
        return;
      }
      if (
        parsed.language !== undefined &&
        typeof parsed.language !== 'string'
      ) {
        badJson('language 必须是字符串');
        return;
      }
      if (parsed.keyterms !== undefined) {
        const validKeyterms =
          typeof parsed.keyterms === 'string' ||
          (Array.isArray(parsed.keyterms) &&
            parsed.keyterms.every((k) => typeof k === 'string'));
        if (!validKeyterms) {
          badJson('keyterms 必须是字符串或字符串数组');
          return;
        }
      }

      audioBuffer = Buffer.from(parsed.audioData, 'base64');
      providerId = parsed.providerId as string | undefined;
      language = parsed.language as string | undefined;
      keyterms =
        parsed.keyterms === undefined
          ? undefined
          : Array.isArray(parsed.keyterms)
            ? (parsed.keyterms as string[])
            : [parsed.keyterms as string];
    }

    if (audioBuffer.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '音频数据为空' } }));
      return;
    }

    const { STTRegistry } =
      await import('@openliri/service/services/voice/services/sttRegistry');
    const { isCloudSttExplicitlyEnabled } =
      await import('@openliri/service/services/voice/services/sttBootstrap');

    // 自动注册 STT 提供者（如尚未注册）：复用 registerDefaults（与 voice_input / bridge 同源，
    // 含本地 Whisper + SenseVoice）；云端/流式仍受 LIRI_ALLOW_CLOUD_STT 隐私门约束。
    if (STTRegistry.getAllProviders().length === 0) {
      const openAIApiKey =
        getRuntimeConfig<string>('ai.openai.apiKey') || undefined;
      await STTRegistry.registerDefaults({
        apiKey: openAIApiKey,
        allowCloudSTT: isCloudSttExplicitlyEnabled(),
      });
    }

    const startTime = Date.now();

    // providerId 是 STTRegistry.transcribe 的第三个独立参数
    const result = await STTRegistry.transcribe(
      audioBuffer,
      {
        language: language,
        keyterms: keyterms
          ? Array.isArray(keyterms)
            ? keyterms
            : [keyterms]
          : undefined,
      },
      providerId || undefined
    );

    const elapsed = Date.now() - startTime;

    const providers = STTRegistry.getAllProviders();
    const actualProviderId =
      typeof result.provider === 'string'
        ? result.provider
        : result.provider?.id;
    const activeProvider =
      (actualProviderId
        ? providers.find((p: { id: string }) => p.id === actualProviderId)
        : undefined) ??
      (providerId
        ? providers.find((p: { id: string }) => p.id === providerId)
        : STTRegistry.getDefaultProvider());
    let activeProviderAvailable = false;
    if (activeProvider) {
      try {
        activeProviderAvailable =
          typeof activeProvider.isAvailable === 'function'
            ? await activeProvider.isAvailable()
            : true;
      } catch {
        // @ignore-catch — 供应商可用性探测失败时视为不可用
        activeProviderAvailable = false;
      }
    }

    // 构建详细状态信息
    const status: string[] = [];
    if (!result.text) {
      status.push('识别文本为空');
      if (activeProvider) {
        status.push(
          `提供者 "${activeProvider.name} (${activeProvider.id})" 不可用`
        );
        if (activeProvider.id === 'local') {
          status.push(
            '本地 STT 需要 Python 3.8+ 和 faster-whisper: pip install faster-whisper'
          );
        } else if (activeProvider.id === 'cloud') {
          status.push('云端 STT 需要配置 OpenAI API 密钥');
        } else if (activeProvider.id === 'stream') {
          status.push('流式 STT 需要配置 WebSocket 端点');
        }
      } else {
        status.push('没有已注册且可用的 STT 提供者');
        status.push(
          '请安装 faster-whisper（pip install faster-whisper）或配置云端/流式 STT 提供者'
        );
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        text: result.text,
        confidence: result.confidence,
        isFinal: result.isFinal,
        duration: result.duration,
        language: result.language,
        segments: result.segments,
        timing: {
          elapsed,
          unit: 'ms',
        },
        provider: activeProvider
          ? {
              id: activeProvider.id,
              name: activeProvider.name,
              type: activeProvider.type,
              available: activeProviderAvailable,
            }
          : null,
        status: status.length > 0 ? status.join('；') : undefined,
      })
    );
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'stt_transcribe' });
    sendError(res, err);
  }
}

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
    const parsed = parseJsonObjectBody(body);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: parsed.message,
      });
      return;
    }
    const settings = parsed.value as Record<string, unknown> & {
      config?: unknown;
    };
    const configValue = settings['config'];
    if (
      configValue !== undefined &&
      (!configValue ||
        typeof configValue !== 'object' ||
        Array.isArray(configValue))
    ) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: 'config 必须为 JSON 对象',
      });
      return;
    }
    if (
      settings['wakeWords'] !== undefined &&
      !Array.isArray(settings['wakeWords'])
    ) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: 'wakeWords 必须为数组',
      });
      return;
    }
    const hotkeysValue = settings['hotkeys'];
    if (
      hotkeysValue !== undefined &&
      (!hotkeysValue ||
        typeof hotkeysValue !== 'object' ||
        Array.isArray(hotkeysValue))
    ) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: 'hotkeys 必须为 JSON 对象',
      });
      return;
    }

    // 主存储: ConfigManager
    configManager.setConfigValue('settings.voice', settings);

    // 同步到默认 VoiceService 单例（保持运行时兼容，避免更新一次性实例丢失）
    const voiceModule = await import('@openliri/service/services/voice');
    const voiceService = voiceModule.default;
    const config = settings['config'] as
      | {
          inputLanguage?: string;
          outputLanguage?: string;
          sttProviderId?: string;
        }
      | undefined;
    voiceService.updateConfig({
      language: config?.inputLanguage || config?.outputLanguage,
      sttProvider: config?.sttProviderId,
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
 * 处理TTS语音合成请求 POST /v1/voice/tts
 *
 * 请求体参数：
 *   - text: 合成文本（必需）
 *   - voiceId: 语音 ID（可选）
 *   - provider: TTS 提供者名称（可选，默认使用默认提供者）
 *   - format: 音频格式（可选，如 'mp3', 'wav', 'opus'，仅对支持多格式的 Provider 生效）
 */
export async function handleTTSSynthesize(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    if (rejectIfVoiceDisabled(res)) return;
    const body = await readRequestBody(req);
    const parsed = parseJsonObjectBody(body);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: parsed.message,
      });
      return;
    }
    const payload = parsed.value;
    const text = payload['text'];
    if (typeof text !== 'string' || text.trim().length === 0) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: 'text 必须为非空字符串',
      });
      return;
    }
    for (const field of ['voiceId', 'provider', 'format'] as const) {
      if (payload[field] !== undefined && typeof payload[field] !== 'string') {
        sendApiError(res, {
          status: 400,
          code: 'invalid_request',
          message: `${field} 必须为字符串`,
        });
        return;
      }
    }
    const speedRaw = payload['speed'];
    if (
      speedRaw !== undefined &&
      (typeof speedRaw !== 'number' || !Number.isFinite(speedRaw))
    ) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: 'speed 必须为有限数字',
      });
      return;
    }
    const voiceId = payload['voiceId'] as string | undefined;
    const provider = payload['provider'] as string | undefined;
    const format = payload['format'] as string | undefined;
    const speed = typeof speedRaw === 'number' ? speedRaw : undefined;

    const { TTSRegistry, EdgeTTSProvider } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    if (TTSRegistry.getProviderNames().length === 0) {
      TTSRegistry.register(new EdgeTTSProvider(), true);
    }
    await applyPersistedTTSProviderConfigs();

    const result = await TTSRegistry.speak(
      {
        text,
        voice: voiceId || 'zh-CN-XiaoxiaoNeural',
        format,
        ...(typeof speed === 'number' && Number.isFinite(speed)
          ? { speed }
          : {}),
      },
      provider
    );

    if (result.success && result.audioData) {
      const audioFormat = result.audioFormat || 'mp3';
      const audioBase64 = result.audioData.toString('base64');
      const audioUrl = `data:audio/${audioFormat};base64,${audioBase64}`;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ audioUrl, audioFormat }));
    } else {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: result.error || 'TTS synthesis failed',
      });
    }
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'tts_synthesize' });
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
      const openAIApiKey =
        getRuntimeConfig<string>('ai.openai.apiKey') || undefined;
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
    await ensureDefaultSTTProvidersRegistered();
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
    await applyPersistedTTSProviderConfigs();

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
    // issue #1991：语音功能禁用时明确拒绝
    if (rejectIfVoiceDisabled(res)) return;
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

    // 首次直接调用时懒注册默认 STT Provider，避免空注册表误报未检测
    await ensureDefaultSTTProvidersRegistered();

    // 使用该唤醒词作为 keyterms 进行 STT 转写
    const result = await STTRegistry.transcribe(audioBuffer, {
      keyterms: [wakeWordId],
    });
    // issue #1991：STT 失败必须如实返回错误，不能伪装 detected:false
    if (result.error) {
      sendApiError(res, {
        status: 503,
        code: 'STT_UNAVAILABLE',
        message: result.error.message || 'STT 转写失败',
      });
      return;
    }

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
    if (rejectIfVoiceDisabled(res)) return;
    let requestedTriggers: string[] | undefined;
    if (typeof (req as { on?: unknown }).on === 'function') {
      const raw = await readRequestBody(req);
      if (raw.trim().length > 0) {
        const parsed = parseJsonObjectBody(raw);
        if (!parsed.ok) {
          sendApiError(res, {
            status: 400,
            code: 'bad_request',
            message: parsed.message,
          });
          return;
        }
        const rawTriggers = parsed.value.triggers;
        if (rawTriggers !== undefined) {
          if (
            !Array.isArray(rawTriggers) ||
            rawTriggers.length === 0 ||
            rawTriggers.some(
              (item) => typeof item !== 'string' || item.trim().length === 0
            )
          ) {
            sendApiError(res, {
              status: 400,
              code: 'bad_request',
              message: 'triggers 必须是非空字符串数组',
            });
            return;
          }
          requestedTriggers = (rawTriggers as string[]).map((t) => t.trim());
        }
      }
    }

    const { STTRegistry } =
      await import('@openliri/service/services/voice/services/sttRegistry');
    await ensureDefaultSTTProvidersRegistered();
    const sttAvailable = await STTRegistry.hasAvailableProvider();
    if (!sttAvailable) {
      sendApiError(res, {
        status: 503,
        code: 'stt_unavailable',
        message:
          '本地 STT 引擎未就绪，无法启动唤醒监听。请先安装 faster-whisper 或 SenseVoice。',
      });
      return;
    }

    const { startWakeListening, loadVoiceWakeConfig, setVoiceWakeTriggers } =
      await import('@openliri/service/voice/VoiceWakeManager');
    const triggers = requestedTriggers
      ? (await setVoiceWakeTriggers(requestedTriggers)).triggers
      : (await loadVoiceWakeConfig()).triggers;
    await startWakeListening(triggers);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        status: 'listening',
        listening: true,
        triggers,
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    void handleError(err, { module: 'http:voice', action: 'wake_start' });
    sendApiError(res, {
      status: /stt|transcrib|provider/i.test(message) ? 503 : 500,
      code: /stt|transcrib|provider/i.test(message)
        ? 'stt_unavailable'
        : 'internal_error',
      message,
      cause: err,
    });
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
    const persisted = await applyPersistedTTSProviderConfigs();

    const providers = TTSRegistry.getProvidersInfo().map((info) => ({
      ...info,
      config: sanitizeProviderConfigForClient(
        info.name,
        persisted[info.name] ?? {}
      ),
    }));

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

/** 校验 provider 配置值类型/格式，避免非法值进入 SSML/运行时配置 */
function validateProviderConfigValues(
  providerName: string,
  config: Record<string, unknown>
): string | null {
  const isNonEmptyString = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;
  switch (providerName) {
    case 'edge': {
      if (
        'voice' in config &&
        (!isNonEmptyString(config.voice) ||
          !/^[A-Za-z0-9-]+$/.test(config.voice))
      ) {
        return 'voice 必须为安全字符串（如 zh-CN-XiaoxiaoNeural）';
      }
      if (
        'rate' in config &&
        (typeof config.rate !== 'string' || !/^[+-]?\d+%$/.test(config.rate))
      ) {
        return 'rate 必须为百分比字符串（如 +10%）';
      }
      if (
        'pitch' in config &&
        (typeof config.pitch !== 'string' || !/^[+-]?\d+Hz$/.test(config.pitch))
      ) {
        return 'pitch 必须为音调字符串（如 +0Hz）';
      }
      return null;
    }
    case 'openai': {
      if ('apiKey' in config && typeof config.apiKey !== 'string') {
        return 'apiKey 必须为字符串';
      }
      if ('model' in config && !isNonEmptyString(config.model)) {
        return 'model 必须为非空字符串';
      }
      if ('format' in config && !isNonEmptyString(config.format)) {
        return 'format 必须为非空字符串';
      }
      return null;
    }
    case 'piper': {
      if ('defaultVoice' in config && !isNonEmptyString(config.defaultVoice)) {
        return 'defaultVoice 必须为非空字符串';
      }
      if (
        'defaultSpeed' in config &&
        (typeof config.defaultSpeed !== 'number' ||
          !Number.isFinite(config.defaultSpeed) ||
          config.defaultSpeed <= 0)
      ) {
        return 'defaultSpeed 必须为有限正数';
      }
      if (
        'timeoutMs' in config &&
        (typeof config.timeoutMs !== 'number' ||
          !Number.isFinite(config.timeoutMs) ||
          config.timeoutMs <= 0)
      ) {
        return 'timeoutMs 必须为有限正数';
      }
      return null;
    }
    default:
      return null;
  }
}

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

    const valueError = validateProviderConfigValues(normalizedName, config);
    if (valueError) {
      logger.warn('拒绝 TTS Provider 非法配置值', {
        provider: providerName,
        error: valueError,
      });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: valueError } }));
      return;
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
      // Provider 内部配置（如 rate/pitch/model）不参与缓存键，配置变更后必须清空音频缓存
      TTSRegistry.clearCache();
    }

    // 持久化已保存配置（合并旧字段，保留未提交字段如 openai apiKey）；失败不破坏运行时保存
    try {
      const persisted = readPersistedTTSProviderConfigs();
      persisted[provider.name] = {
        ...(persisted[provider.name] ?? {}),
        ...config,
      };
      configManager.setConfigValue(TTS_PROVIDER_CONFIGS_KEY, persisted);
    } catch (persistErr) {
      logger.warn('TTS Provider 配置持久化失败', {
        provider: provider.name,
        error:
          persistErr instanceof Error ? persistErr.message : String(persistErr),
      });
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
// ═════════════════════════════════════════════════════════════════

/**
 * 处理列出人设列表 GET /v1/tts/personas
 */
export async function handleListPersonas(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const personas = TTSPersonaManager.listDetail();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(personas));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'list_personas' });
    sendError(res, err);
  }
}

/**
 * 处理创建人设 POST /v1/tts/personas
 */
export async function handleCreatePersona(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsed = parseJsonObjectBody(body);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: parsed.message,
      });
      return;
    }
    const validated = validatePersonaPayload(parsed.value, true);
    if (!validated.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: validated.message,
      });
      return;
    }

    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const persona = TTSPersonaManager.create(
      validated.value as Parameters<typeof TTSPersonaManager.create>[0]
    );

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(persona));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'create_persona' });
    sendError(res, err);
  }
}

/**
 * 处理获取单个人设 GET /v1/tts/personas/:id
 */
export async function handleGetPersona(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  personaId: string
): Promise<void> {
  try {
    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const persona = TTSPersonaManager.get(personaId);
    if (!persona) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `人设 "${personaId}" 不存在` } })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(persona));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'get_persona' });
    sendError(res, err);
  }
}

/**
 * 处理更新人设 PUT /v1/tts/personas/:id
 */
export async function handleUpdatePersona(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  personaId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsed = parseJsonObjectBody(body);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: parsed.message,
      });
      return;
    }
    const validated = validatePersonaPayload(parsed.value, false);
    if (!validated.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: validated.message,
      });
      return;
    }

    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const success = TTSPersonaManager.update(personaId, validated.value);
    if (!success) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `人设 "${personaId}" 不存在` } })
      );
      return;
    }

    const updated = TTSPersonaManager.get(personaId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'update_persona' });
    sendError(res, err);
  }
}

/**
 * 处理删除人设 DELETE /v1/tts/personas/:id
 */
export async function handleDeletePersona(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  personaId: string
): Promise<void> {
  try {
    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const success = TTSPersonaManager.delete(personaId);
    if (!success) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `人设 "${personaId}" 不存在` } })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'delete_persona' });
    sendError(res, err);
  }
}

// ═════════════════════════════════════════════════════════════════
// TTS Additional Endpoints
// ═════════════════════════════════════════════════════════════════

/**
 * 处理 TTS 合成别名 POST /v1/tts/synthesize
 * 与 /v1/voice/tts 相同逻辑，提供更语义化的路径
 */
export async function handleTTSSynthesizeAlias(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  await handleTTSSynthesize(req, res);
}

/**
 * 停止当前 TTS 合成 POST /v1/tts/stop
 */
export async function handleTTSStop(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSRegistry } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    TTSRegistry.stopAll();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'tts_stop' });
    sendError(res, err);
  }
}

/**
 * TTS 健康检测 GET /v1/tts/health
 * 返回各 Provider 状态、熔断器状态
 */
export async function handleTTSHealth(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSRegistry, EdgeTTSProvider } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    if (TTSRegistry.getProviderNames().length === 0) {
      TTSRegistry.register(new EdgeTTSProvider(), true);
    }
    await applyPersistedTTSProviderConfigs();

    const providerNames = TTSRegistry.getProviderNames();
    const providerInfos = TTSRegistry.getProvidersInfo();
    const providerDetails = await Promise.all(
      providerInfos.map(async (info) => {
        const provider = TTSRegistry.getProvider(info.name);
        let available = Boolean(provider);
        if (provider?.isAvailable) {
          try {
            available = await provider.isAvailable();
          } catch {
            // @ignore-catch — 供应商可用性探测失败时视为不可用
            available = false;
          }
        }
        return { ...info, available };
      })
    );

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        available: providerDetails.some((p) => p.available),
        providers: providerNames,
        providerDetails,
      })
    );
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'tts_health' });
    sendError(res, err);
  }
}

/**
 * 获取默认人设 GET /v1/tts/personas/default
 */
export async function handleGetDefaultPersona(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const defaultPersona = TTSPersonaManager.getDefault();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(defaultPersona ?? null));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'get_default_persona',
    });
    sendError(res, err);
  }
}

/**
 * 列出所有人设绑定关系 GET /v1/tts/personas/bindings
 *
 * 返回按 personaId 分组的数据格式，与前端 TTSPersonaManager 期望一致：
 *   [{ personaId: string, agents: [{ agentId: string, agentName: string }] }]
 */
export async function handleListPersonaBindings(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const flatBindings = TTSPersonaManager.listBindings();

    // 将扁平绑定关系按 personaId 分组
    const grouped = new Map<
      string,
      Array<{ agentId: string; agentName: string }>
    >();
    for (const { agentId, personaId } of flatBindings) {
      if (!grouped.has(personaId)) {
        grouped.set(personaId, []);
      }
      grouped.get(personaId)!.push({ agentId, agentName: agentId });
    }

    const result = Array.from(grouped.entries()).map(([personaId, agents]) => ({
      personaId,
      agents,
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'list_persona_bindings',
    });
    sendError(res, err);
  }
}

/**
 * 设为默认人设 PUT /v1/tts/personas/:id/default
 */
export async function handleSetDefaultPersona(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  personaId: string
): Promise<void> {
  try {
    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const body = await readRequestBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'JSON body must be an object' } })
      );
      return;
    }
    const setDefault = (parsed as Record<string, unknown>).setDefault;
    if (typeof setDefault !== 'boolean') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'setDefault 必须为布尔值' },
        })
      );
      return;
    }
    const existing = TTSPersonaManager.get(personaId);
    if (!existing) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `人设 "${personaId}" 不存在` } })
      );
      return;
    }
    // setDefault: true 设为默认，false 取消默认
    if (setDefault === false) {
      TTSPersonaManager.setDefault(null);
    } else {
      const success = TTSPersonaManager.setDefault(personaId);
      if (!success) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: `人设 "${personaId}" 不存在` } })
        );
        return;
      }
    }

    const updated = TTSPersonaManager.get(personaId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    void handleError(err, {
      module: 'http:voice',
      action: 'set_default_persona',
    });
    sendError(res, err);
  }
}

/**
 * 人设绑定到 Agent PUT /v1/tts/personas/:id/bind
 */
export async function handleBindPersona(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  personaId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { agentId } = JSON.parse(body);

    if (!agentId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '缺少必填字段 agentId' } }));
      return;
    }

    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const success = TTSPersonaManager.bindToAgent(agentId, personaId);
    if (!success) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `人设 "${personaId}" 不存在` } })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, agentId, personaId }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'bind_persona' });
    sendError(res, err);
  }
}

/**
 * 人设取消绑定 Agent DELETE /v1/tts/personas/:id/bind
 */
export async function handleUnbindPersona(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  personaId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { agentId } = JSON.parse(body);

    if (!agentId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '缺少必填字段 agentId' } }));
      return;
    }

    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    // #2032：仅当 Agent 当前确实绑定的是请求的 personaId 才解除
    const bound = TTSPersonaManager.getPersonaForAgent(agentId);
    if (!bound || bound.id !== personaId) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `Agent "${agentId}" 未绑定人设 "${personaId}"` },
        })
      );
      return;
    }
    TTSPersonaManager.unbindFromAgent(agentId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, agentId, personaId }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'unbind_persona' });
    sendError(res, err);
  }
}
