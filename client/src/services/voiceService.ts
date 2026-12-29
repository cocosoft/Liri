import {
  httpLegacy as http,
  http as apiHttp,
  HTTPClientError,
} from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { getOTelTracing } from "../monitoring/otel";
import i18n from "../i18n";

// STTResult、STTSegment、VoiceSession 来自共享类型定义
import type { STTResult, STTSegment, VoiceSession } from "@shared/types";

// 保持向后兼容：原有从 voiceService 导入这些类型的地方仍可正常工作
export type { STTResult, STTSegment, VoiceSession };

/** STT 提供者类型，值由后端 STTRegistry 动态注册 */
export type VoiceProvider = string;

/** 前端 UI 语音状态 */
export interface VoiceState {
  isRecording: boolean;
  isProcessing: boolean;
  isPlaying: boolean;
  currentSessionId: string | null;
  error: string | null;
}

/** 前端音频配置 */
export interface AudioConfig {
  provider: VoiceProvider;
  inputDeviceId?: string;
  outputDeviceId?: string;
  wakeWordEnabled: boolean;
  wakeWord: string;
  autoPlayTTS: boolean;
  voiceId: string;
  inputLanguage: string;
  outputLanguage: string;
  /** STT 引擎提供者 ID（如 "local"、"cloud"） */
  sttProviderId: string;
  /** STT 语言（如 "zh-CN"） */
  sttLanguage?: string;
  /** 3.4/P1-1：是否启用后端流式 STT 字幕（默认 true，关闭时降级浏览器 SpeechRecognition） */
  useStreamingSTT?: boolean;
  /** Issue #1781：字幕自动翻译开关（目标语言复用 outputLanguage） */
  subtitleAutoTranslate?: boolean;
}

/** 语音子系统健康状态（GET /v1/voice/health） */
export interface VoiceHealthStatus {
  status: string;
  message?: string;
  tts?: { available: boolean; providers: string[] };
  stt?: { available: boolean; providers: string[] };
}

/** 唤醒词配置 */
export interface WakeWord {
  id: string;
  phrase: string;
  sensitivity: number;
  enabled: boolean;
}

/** 前端语音设置（含配置、唤醒词、快捷键） */
export interface VoiceSettings {
  config: AudioConfig;
  wakeWords: WakeWord[];
  hotkeys: Record<string, string>;
}

/** 统一设置端点仅在这些“不可用”错误时回退旧端点；4xx 校验错误直接抛出 */
function shouldFallbackToLegacy(err: unknown): boolean {
  return (
    err instanceof HTTPClientError &&
    (err.status === 0 ||
      err.status === 404 ||
      err.status === 405 ||
      err.status === 501)
  );
}

const voiceService = {
  /**
   * 获取语音设置
   * Phase 2.3: 端点从 /v1/voice/settings 迁移到统一设置端点
   *   GET /v1/settings/voice，存储后端为 ConfigManager。
   *   响应格式: { namespace, value: VoiceSettings }
   *   兼容旧端点 GET /v1/voice/settings 的 VoiceSettings 直出格式。
   */
  async getSettings(): Promise<VoiceSettings> {
    try {
      const response = await http.get<{
        namespace: string;
        value: VoiceSettings;
        success?: boolean;
      }>(ENDPOINTS.settings.voice);
      const normalized = unwrapVoiceSettings(response);
      if (normalized) return normalized;
    } catch (err) {
      // 统一端点不可用时回退旧端点；4xx 等错误直接抛出
      if (!shouldFallbackToLegacy(err)) throw err;
    }
    const legacyResponse = await http.get<VoiceSettings>(
      ENDPOINTS.voice.settings,
    );
    const normalized = unwrapVoiceSettings(legacyResponse);
    if (!normalized) {
      throw new Error(i18n.t("voice.settingsLoadFailed"));
    }
    return normalized;
  },

  /**
   * 更新语音设置
   * Phase 2.3: 端点从 /v1/voice/settings 迁移到统一设置端点
   */
  async updateSettings(
    settings: Partial<VoiceSettings>,
  ): Promise<VoiceSettings> {
    try {
      const response = await http.put<{
        success: boolean;
        value: VoiceSettings;
        namespace: string;
      }>(ENDPOINTS.settings.voice, settings);
      // 新 API 返回 { success, namespace, value }，value 中即为 VoiceSettings
      const normalized = unwrapVoiceSettings(response);
      if (normalized) return normalized;
    } catch (err) {
      // 统一端点不可用时回退旧端点；4xx 等错误直接抛出
      if (!shouldFallbackToLegacy(err)) throw err;
    }
    // 回退：旧端点（后端现同时返回 value 与 config）
    const legacyResponse = await http.put<VoiceSettings>(
      ENDPOINTS.voice.settings,
      settings,
    );
    const normalized = unwrapVoiceSettings(legacyResponse);
    if (!normalized) {
      throw new Error(i18n.t("voice.settingsSaveFailed"));
    }
    return normalized;
  },

  async startSession(): Promise<VoiceSession> {
    const response = await http.post<VoiceSession>(
      ENDPOINTS.voice.sessionStart,
    );
    return response;
  },

  async endSession(sessionId: string): Promise<VoiceSession> {
    const response = await http.post<VoiceSession>(
      ENDPOINTS.voice.sessionEnd(sessionId),
    );
    return response;
  },

  async getSessions(
    limit: number = 20,
  ): Promise<{ sessions: VoiceSession[]; total: number }> {
    const response = await http.get<{
      sessions: VoiceSession[];
      total: number;
    }>(`${ENDPOINTS.voice.sessions}?limit=${limit}`);
    return response;
  },

  async getSession(sessionId: string): Promise<VoiceSession> {
    const response = await http.get<VoiceSession>(
      ENDPOINTS.voice.sessionById(sessionId),
    );
    return response;
  },

  async synthesizeSpeech(text: string, voiceId?: string): Promise<string> {
    const response = await http.post<{ audioUrl: string }>(
      ENDPOINTS.voice.tts,
      {
        text,
        voiceId,
      },
    );
    return response.audioUrl;
  },

  async getProviders(): Promise<VoiceProvider[]> {
    const response = await http.get<VoiceProvider[]>(ENDPOINTS.voice.providers);
    return response;
  },

  async getVoices(
    provider: VoiceProvider,
  ): Promise<{ id: string; name: string; language: string }[]> {
    const response = await http.get<
      { id: string; name: string; language: string }[]
    >(`${ENDPOINTS.voice.voices}?provider=${provider}`);
    return response;
  },

  /**
   * STT 语音转录
   * 优先使用二进制（FormData）上传，规避 base64 编解码开销；
   * 不支持时回退到 JSON + base64。
   * 离线时抛出友好提示而非原始网络异常。
   *
   * @param audioBlob 音频 Blob 数据
   * @param options 转录选项
   */
  async transcribe(
    audioBlob: Blob,
    options?: {
      providerId?: string;
      language?: string;
      keyterms?: string[];
    },
  ): Promise<STTResult> {
    return getOTelTracing().asyncWrap("services:voice:transcribe", async () => {
      // L15: 离线检测 — 网络不可用时给出友好提示
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return Promise.reject(new Error(i18n.t("voice.offlineSttUnavailable")));
      }

      // L4/L5: 优先使用二进制传输（FormData / multipart）
      let serverError: Error | null = null;
      try {
        const formData = new FormData();
        formData.append("audio", audioBlob, "recording.wav");
        if (options?.providerId)
          formData.append("providerId", options.providerId);
        if (options?.language) formData.append("language", options.language);
        if (options?.keyterms) {
          formData.append("keyterms", JSON.stringify(options.keyterms));
        }

        // 加固部署鉴权专项（2026-08-30）：原裸 fetch("/v1/voice/transcribe")——
        // Tauri 下相对路径到不了后端 + 无 X-API-Key 必 401。改走 apiHttp（proxyFetch 注入密钥）。
        const res = await apiHttp.post<STTResult>(
          ENDPOINTS.voice.transcribe,
          formData,
        );

        if (!res.ok) {
          // 服务端明确错误：记录后跳出 try 直接抛出，不得当作传输失败触发 base64 重试
          serverError = new Error(
            i18n.t("voice.serverResponseAbnormal", {
              error: res.error?.message || i18n.t("errors.unknown"),
            }),
          );
        } else {
          return res.data as STTResult;
        }
      } catch {
        // 降级：仅二进制传输异常时回退到 JSON + base64
        return new Promise((resolve, reject) => {
          const reader = new FileReader();

          reader.onload = async () => {
            try {
              const base64 = (reader.result as string).split(",")[1];
              const result = await http.post<STTResult>(
                ENDPOINTS.voice.transcribe,
                {
                  audioData: base64,
                  providerId: options?.providerId,
                  language: options?.language,
                  keyterms: options?.keyterms,
                },
              );
              resolve(result);
            } catch (err) {
              reject(err);
            }
          };

          reader.onerror = () =>
            reject(new Error(i18n.t("voice.readAudioFileFailed")));
          reader.readAsDataURL(audioBlob);
        });
      }
      throw serverError ?? new Error(i18n.t("errors.unknown"));
    });
  },

  // ═══════════════════════════════════════════
  // TTS 合成相关方法
  // ═══════════════════════════════════════════

  /**
   * 获取 TTS 提供商列表
   * 底层调用 GET /v1/tts/providers，返回 TTS Provider 名称列表（不要与 STT 的 /v1/voice/providers 混淆）。
   */
  async getTTSProviders(): Promise<string[]> {
    const response = await http.get<Array<{ name: string }>>(
      ENDPOINTS.tts.providers,
    );
    return Array.isArray(response) ? response.map((p) => p.name) : [];
  },

  /**
   * 获取 TTS 提供商详细信息列表
   * 底层调用 GET /v1/tts/providers，返回含 supportedFormats 的详情。
   */
  async getTTSProvidersDetail(): Promise<
    Array<{ name: string; supportedFormats: string[] }>
  > {
    const response = await http.get<
      Array<{ name: string; supportedFormats: string[] }>
    >(ENDPOINTS.tts.providers);
    return response;
  },

  /**
   * 获取 TTS 健康状态
   * 底层调用 GET /v1/tts/health。
   */
  async getTTSHealth(): Promise<{
    status: string;
    available?: boolean;
    providers: string[];
    providerDetails: Array<{
      name: string;
      supportedFormats: string[];
      available?: boolean;
    }>;
  }> {
    const response = await http.get<{
      status: string;
      available?: boolean;
      providers: string[];
      providerDetails: Array<{
        name: string;
        supportedFormats: string[];
        available?: boolean;
      }>;
    }>(ENDPOINTS.tts.health);
    return response;
  },

  /**
   * 保存指定提供商的配置信息
   *
   * @param provider 提供商 ID（如 "openai"、"piper"）
   * @param config   Provider 专用配置对象
   */
  async saveProviderConfig(
    provider: string,
    config: Record<string, unknown>,
  ): Promise<void> {
    await http.post(ENDPOINTS.tts.providerConfig(provider), config);
  },

  /**
   * 合成语音（含格式选择）
   * 在基础 synthesizeSpeech 上扩展 format 参数；后端当前可能忽略 format。
   *
   * @param text    待合成文本
   * @param options 合成选项（voiceId / format 等）
   */
  async synthesizeWithFormat(
    text: string,
    options?: { voiceId?: string; format?: string },
  ): Promise<string> {
    const response = await http.post<{ audioUrl: string }>(
      ENDPOINTS.voice.tts,
      {
        text,
        voiceId: options?.voiceId,
        format: options?.format,
      },
    );
    return response.audioUrl;
  },

  /** 启动唤醒词监听（可选更新触发词） */
  async wakeStart(triggers?: string[]): Promise<{
    success: boolean;
    status?: string;
    listening?: boolean;
    triggers?: string[];
  }> {
    return http.post(ENDPOINTS.voice.wakeStart, triggers ? { triggers } : {});
  },

  /** 停止唤醒词监听 */
  async wakeStop(): Promise<{ success: boolean; status?: string }> {
    return http.post(ENDPOINTS.voice.wakeStop, {});
  },

  /** 查询唤醒词监听状态 */
  async wakeStatus(): Promise<{ listening: boolean; triggers: string[] }> {
    return http.get(ENDPOINTS.voice.wakeStatus);
  },

  /**
   * 检测语音子系统健康状态
   * GET /v1/voice/health 返回 { status, tts: { available, providers }, stt: { available, providers } }。
   * 请求失败时返回 "unavailable"。
   */
  async checkTTSHealth(): Promise<VoiceHealthStatus> {
    try {
      return await http.get<VoiceHealthStatus>(ENDPOINTS.voice.health);
    } catch {
      return { status: "unavailable", message: "健康检测端点不可用" };
    }
  },
};

/** 从统一设置端点 / 旧语音端点响应中提取 VoiceSettings */
function unwrapVoiceSettings(raw: unknown): VoiceSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.value && typeof obj.value === "object"
      ? (obj.value as Record<string, unknown>)
      : obj;
  if (!candidate.config || typeof candidate.config !== "object") return null;
  return {
    config: candidate.config as AudioConfig,
    wakeWords: Array.isArray(candidate.wakeWords)
      ? (candidate.wakeWords as WakeWord[])
      : [],
    hotkeys:
      candidate.hotkeys && typeof candidate.hotkeys === "object"
        ? (candidate.hotkeys as Record<string, string>)
        : {},
  };
}

export { voiceService };

// 流式 STT（3.4/P1-1）已拆分至 ./sttStream（R04-001 文件行数治理，
// 2026-08-31），re-export 保持调用方兼容。
export { createSTTStream } from "./sttStream";
export type { STTStreamClient } from "./sttStream";
