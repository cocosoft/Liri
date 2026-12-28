/**
 * 语音共享会话辅助、STT 与 Persona/TTS 处理器（P2 切片 49 / issue #1804 自 voice-handlers.ts 抽出）
 */
import http from 'http';
import {
  sendApiError,
  sendError,
  readRequestBody,
  readRawBody,
  parseMultipartBody,
} from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { configManager } from '@openliri/infra/config';

export function isVoiceDisabled(): boolean {
  try {
    return configManager.getGlobalConfig().voiceEnabled === false;
  } catch {
    // @ignore-catch — 配置不可读时默认未禁用语音
    return false;
  }
}

/** 显式禁用语音时统一 403，未配置/undefined 保持兼容放行 */
export function rejectIfVoiceDisabled(res: http.ServerResponse): boolean {
  if (!isVoiceDisabled()) return false;
  sendApiError(res, {
    status: 403,
    code: 'voice_disabled',
    message: '语音模式已禁用，请先执行 /voice enable',
  });
  return true;
}

// ========== 语音会话内存存储 ==========

/** 语音会话信息 */
export interface VoiceSessionInfo {
  id: string;
  startedAt: number;
  endedAt: number | null;
  duration: number | null;
  transcript: string;
  responseAudioUrl: string | null;
  status: 'active' | 'completed' | 'failed';
}

/** 语音会话内存存储（进程级，服务重启后重置） */
export const voiceSessions = new Map<string, VoiceSessionInfo>();

/** 最大语音会话数（防止内存无限增长） */
export const MAX_VOICE_SESSIONS = 100;
/** 已结束/超时会话保留 TTL */
const VOICE_SESSION_TTL_DAYS = 1;
export const VOICE_SESSION_TTL_MS =
  VOICE_SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;

export function pruneExpiredVoiceSessions(now: number = Date.now()): void {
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
      const parsed = JSON.parse(body);

      if (!parsed.audioData) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'audioData 是必需的（base64 编码的音频数据）' },
          })
        );
        return;
      }

      audioBuffer = Buffer.from(parsed.audioData, 'base64');
      providerId = parsed.providerId;
      language = parsed.language;
      keyterms = parsed.keyterms
        ? Array.isArray(parsed.keyterms)
          ? parsed.keyterms
          : [parsed.keyterms]
        : undefined;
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
      const openAIApiKey = configManager.env('OPENAI_API_KEY') || undefined;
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
    const options = JSON.parse(body);

    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const persona = TTSPersonaManager.create(options);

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
    const partial = JSON.parse(body);

    const { TTSPersonaManager } =
      await import('@openliri/service/services/voice/services/ttsPersonaManager');

    const success = TTSPersonaManager.update(personaId, partial);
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
    const { setDefault } = JSON.parse(body);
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

    TTSPersonaManager.unbindFromAgent(agentId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, agentId, personaId }));
  } catch (err) {
    void handleError(err, { module: 'http:voice', action: 'unbind_persona' });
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
    const { text, voiceId, provider, format, speed } = JSON.parse(body);

    const { TTSRegistry, EdgeTTSProvider } =
      await import('@openliri/service/services/voice/services/ttsProvider');

    if (TTSRegistry.getProviderNames().length === 0) {
      TTSRegistry.register(new EdgeTTSProvider(), true);
    }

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
