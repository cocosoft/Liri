/**
 * Voice Store — 独立 Zustand Store
 *
 * 语音设置、录制、WebSocket、字幕、唤醒词、TTS 全部合并为一个 Store。
 * 原状态从 appStore 迁出，现已为真实独立 Store。
 */

import { create } from "zustand";
import {
  voiceService,
  type VoiceHealthStatus,
  type VoiceSettings,
  type VoiceSession,
} from "../services/voiceService";
import { translateSubtitleText } from "../services/translateService";
import { getApiSecret } from "../services/backendUrl";
import { STORAGE_KEYS } from "../constants/storage";
import {
  startPcmCollector,
  type PcmCollectorHandle,
} from "../utils/pcmCollector";
import { handleClientError } from "@/utils/handleError";
import i18n from "../i18n";

export type { VoiceSettings, VoiceSession };

/** 字幕条目 */
export interface SubtitleEntry {
  text: string;
  timestamp: number;
  isFinal: boolean;
  confidence?: number;
}

interface VoiceState {
  // ---- Voice ----
  settings: VoiceSettings | null;
  sessions: VoiceSession[];
  currentSession: VoiceSession | null;
  sessionState: string;
  wsConnected: boolean;
  isRecording: boolean;
  isProcessing: boolean;
  isPlaying: boolean;
  error: string | null;
  audioLevel: number;
  micStatus: { status: string; audioLevel: number } | null;

  // ---- Subtitle ----
  interimText: string;
  finalText: string;
  subtitleStatus: "idle" | "listening" | "processing" | "done";
  /** Issue #1781：字幕译文与翻译状态 */
  translatedText: string;
  subtitleTargetLang: string | null;
  translationError: string | null;
  translationStatus: "idle" | "translating" | "done" | "error";

  // ---- Wake Word ----
  wakeWordEnabled: boolean;
  wakeWordTriggers: string[];
  wakeWordListening: boolean;
  wakeWordTriggered: string | null;
  wakeWsConnected: boolean;

  // ---- TTS ----
  ttsProviders: string[];
  ttsVoices: { id: string; name: string; language: string }[];
  ttsHealth: VoiceHealthStatus;

  // ---- Actions ----
  loadSettings: () => Promise<void>;
  updateSettings: (updates: Partial<VoiceSettings>) => Promise<void>;
  connectWebSocket: () => Promise<void>;
  disconnectWebSocket: () => void;
  startRecording: () => Promise<void>;
  stopRecording: () => Promise<void>;
  playResponse: (audioUrl: string) => Promise<void>;
  stopPlayback: () => void;
  clearError: () => void;
  /** Issue #1781：按设置自动翻译字幕 final 文本 */
  translateSubtitle: (text: string) => Promise<void>;
  /** 新一轮录音/清空时重置字幕译文状态（并使迟到翻译结果失效） */
  resetSubtitleTranslation: () => void;

  toggleWakeWord: () => Promise<void>;
  setWakeWordTriggers: (triggers: string[]) => Promise<void>;
  connectWakeWordWebSocket: () => Promise<void>;
  disconnectWakeWordWebSocket: () => void;

  loadTTSProviders: () => Promise<void>;
  loadTTSVoices: (provider: string) => Promise<void>;
  checkTTSHealth: () => Promise<void>;
}

/** 当前播放的 TTS 音频（供 stopPlayback / 连播替换真正停止旧音频） */
let currentAudio: HTMLAudioElement | null = null;

/** Issue #1781：字幕翻译请求代际（新录音/重置后丢弃迟到结果） */
let subtitleTranslationSeq = 0;

/** #1779：实时语音 WS / 采集 / 播放资源 */
let realtimeWs: WebSocket | null = null;
let realtimePcmHandle: PcmCollectorHandle | null = null;
let realtimeMicStream: MediaStream | null = null;
let realtimePingTimer: ReturnType<typeof setInterval> | null = null;
let realtimeAudioContext: AudioContext | null = null;
let realtimeAudioCursor = 0;

/** #1780：唤醒词 WS / 采集资源 */
let wakeWs: WebSocket | null = null;
let wakePcmHandle: PcmCollectorHandle | null = null;
let wakeMicStream: MediaStream | null = null;

function voiceWsBaseUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}`;
}

function buildVoiceWsSubProtocols(): string[] {
  const protocols: string[] = [];
  const secret = getApiSecret();
  if (secret) protocols.push(`liri-auth-${secret}`);
  try {
    const token =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(STORAGE_KEYS.authToken)
        : null;
    if (token) protocols.push(`liri-session-${token}`);
  } catch {
    // @ignore-catch localStorage 不可用时仅使用共享密钥路径
  }
  return protocols;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    stream.getTracks().forEach((track) => track.stop());
  } catch {
    // @ignore-catch 停止媒体轨道失败不影响清理流程
  }
}

function stopRealtimeMedia(): void {
  activeRealtimeSources = 0;
  if (realtimePcmHandle) {
    realtimePcmHandle.stop();
    realtimePcmHandle = null;
  }
  stopStreamTracks(realtimeMicStream);
  realtimeMicStream = null;
  if (realtimePingTimer) {
    clearInterval(realtimePingTimer);
    realtimePingTimer = null;
  }
  if (realtimeAudioContext) {
    try {
      void realtimeAudioContext.close();
    } catch {
      // @ignore-catch 关闭音频上下文失败不影响清理
    }
    realtimeAudioContext = null;
  }
  realtimeAudioCursor = 0;
}

function stopWakeCapture(): void {
  if (wakePcmHandle) {
    wakePcmHandle.stop();
    wakePcmHandle = null;
  }
  stopStreamTracks(wakeMicStream);
  wakeMicStream = null;
}

/** issue #2060：追踪实时 PCM 播放源，全部结束后复位 isPlaying */
let activeRealtimeSources = 0;
let setRealtimePlaying: ((playing: boolean) => void) | null = null;

/** 播放服务端 audio.delta（base64 PCM16 mono 24k） */
function playRealtimePcm(base64: string): void {
  try {
    if (!base64) return;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const pcm = new Int16Array(bytes.buffer);
    const floats = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      floats[i] = pcm[i] / 0x8000;
    }
    const AC =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AC) return;
    if (!realtimeAudioContext) {
      realtimeAudioContext = new AC();
    }
    const ctx = realtimeAudioContext;
    const buffer = ctx.createBuffer(1, floats.length, 24000);
    buffer.getChannelData(0).set(floats);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const now = ctx.currentTime;
    if (realtimeAudioCursor < now) realtimeAudioCursor = now;
    activeRealtimeSources += 1;
    source.onended = () => {
      activeRealtimeSources = Math.max(0, activeRealtimeSources - 1);
      if (activeRealtimeSources === 0) {
        setRealtimePlaying?.(false);
      }
    };
    source.start(realtimeAudioCursor);
    realtimeAudioCursor += buffer.duration;
  } catch {
    // @ignore-catch 单个音频块解码/播放失败不应中断会话
  }
}

export const useVoiceStore = create<VoiceState>((set, get) => {
  setRealtimePlaying = (playing: boolean) => set({ isPlaying: playing });
  const handleRealtimeMessage = (raw: unknown, ws: WebSocket): void => {
    if (realtimeWs !== ws) return;
    let data: Record<string, unknown>;
    try {
      data =
        typeof raw === "string"
          ? (JSON.parse(raw) as Record<string, unknown>)
          : (JSON.parse(String(raw)) as Record<string, unknown>);
    } catch {
      // @ignore-catch 非 JSON 服务端消息忽略
      return;
    }
    switch (String(data.type ?? "")) {
      case "session.ready":
        set({ wsConnected: true, sessionState: "connected" });
        break;
      case "session.state_change": {
        const state = String(data.state ?? "");
        if (state) {
          set({
            sessionState: state,
            ...(state === "disconnected" || state === "error"
              ? { wsConnected: false }
              : {}),
          });
        }
        break;
      }
      case "audio.delta":
        playRealtimePcm(String(data.data ?? ""));
        set({ isPlaying: true });
        break;
      case "transcript.delta":
        set({
          interimText: get().interimText + String(data.delta ?? ""),
          subtitleStatus: "listening",
        });
        break;
      case "transcript.done": {
        const text = String(data.text ?? "");
        set({
          finalText: text,
          interimText: "",
          subtitleStatus: "done",
        });
        if (text) void get().translateSubtitle(text);
        break;
      }
      case "turn.started":
        set({ interimText: "", subtitleStatus: "listening" });
        break;
      case "error":
        set({
          error: String(data.message ?? "实时语音会话错误"),
        });
        break;
      case "session.ended":
        stopRealtimeMedia();
        set({
          wsConnected: false,
          sessionState: "disconnected",
          isPlaying: false,
          // #2751：服务端结束会话后麦克风/录音状态必须同步复位，避免假聆听
          isRecording: false,
          isProcessing: false,
          audioLevel: 0,
        });
        break;
      case "pong":
      default:
        break;
    }
  };

  const handleWakeMessage = (raw: unknown, ws: WebSocket): void => {
    if (wakeWs !== ws) return;
    let data: Record<string, unknown>;
    try {
      data =
        typeof raw === "string"
          ? (JSON.parse(raw) as Record<string, unknown>)
          : (JSON.parse(String(raw)) as Record<string, unknown>);
    } catch {
      // @ignore-catch 非 JSON 唤醒消息忽略
      return;
    }
    if (data.type !== "wakeword_detected") return;
    const payload =
      data.data && typeof data.data === "object"
        ? (data.data as Record<string, unknown>)
        : data;
    const matched =
      typeof payload.matchedTrigger === "string" ? payload.matchedTrigger : "";
    set({
      wakeWordTriggered: matched || null,
      wakeWordListening: true,
      error: null,
    });
  };

  return {
    // ---- Voice ----
    settings: null,
    sessions: [],
    currentSession: null,
    sessionState: "idle",
    wsConnected: false,
    isRecording: false,
    isProcessing: false,
    isPlaying: false,
    error: null,
    audioLevel: 0,
    micStatus: null,

    // ---- Subtitle ----
    interimText: "",
    finalText: "",
    subtitleStatus: "idle",
    translatedText: "",
    subtitleTargetLang: null,
    translationError: null,
    translationStatus: "idle",

    // ---- Wake Word ----
    wakeWordEnabled: false,
    wakeWordTriggers: [],
    wakeWordListening: false,
    wakeWordTriggered: null,
    wakeWsConnected: false,

    // ---- TTS ----
    ttsProviders: [],
    ttsVoices: [],
    ttsHealth: { status: "unknown" },

    // ---- Voice Actions ----
    loadSettings: async () => {
      try {
        const settings = await voiceService.getSettings();
        const wakeWordPhrases = Array.isArray(settings.wakeWords)
          ? settings.wakeWords
              .map((word) =>
                typeof word.phrase === "string" ? word.phrase.trim() : "",
              )
              .filter(Boolean)
          : [];
        set({
          settings,
          error: null,
          ...(wakeWordPhrases.length > 0
            ? { wakeWordTriggers: wakeWordPhrases }
            : {}),
        });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "loadSettings" },
          "warn",
        );
        set({ error: e instanceof Error ? e.message : "加载语音设置失败" });
      }
    },

    updateSettings: async (updates) => {
      const { settings } = get();
      if (!settings) return;
      set({ isProcessing: true, error: null });
      try {
        const updated = await voiceService.updateSettings({
          ...settings,
          ...updates,
        });
        set({ settings: updated });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "updateSettings" },
          "warn",
        );
        set({ error: e instanceof Error ? e.message : "更新语音设置失败" });
      } finally {
        set({ isProcessing: false });
      }
    },

    connectWebSocket: async () => {
      if (
        realtimeWs &&
        (realtimeWs.readyState === 0 || realtimeWs.readyState === 1)
      ) {
        if (realtimeWs.readyState === 1) set({ wsConnected: true });
        return;
      }
      let settings = get().settings;
      if (!settings) {
        try {
          settings = await voiceService.getSettings();
          set({ settings });
        } catch (e) {
          // @ignore-catch 读取设置失败时给出明确错误，不假装已连接
          handleClientError(
            e,
            { module: "stores:voiceStore", action: "connectWebSocket" },
            "warn",
          );
          set({
            wsConnected: false,
            sessionState: "error",
            error:
              e instanceof Error
                ? e.message
                : "加载语音设置失败，无法连接实时语音",
          });
          return;
        }
      }
      const provider = settings?.config?.provider ?? "openai";
      if (provider !== "gemini" && provider !== "openai") {
        set({
          wsConnected: false,
          sessionState: "error",
          error: "实时语音仅支持 Gemini / OpenAI 提供方",
        });
        return;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          `${voiceWsBaseUrl()}/voice`,
          buildVoiceWsSubProtocols(),
        );
      } catch (e) {
        // @ignore-catch 构造 WebSocket 失败时回报错误
        set({
          wsConnected: false,
          sessionState: "error",
          error: e instanceof Error ? e.message : "实时语音连接失败",
        });
        return;
      }
      realtimeWs = ws;
      set({ wsConnected: false, sessionState: "connecting", error: null });
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = (): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          if (ws.readyState === 0) {
            set({
              wsConnected: false,
              sessionState: "error",
              error: "实时语音连接超时",
            });
            try {
              ws.close();
            } catch {
              // @ignore-catch 超时清理关闭失败忽略
            }
            done();
          }
        }, 10000);
        ws.onopen = () => {
          if (realtimeWs !== ws) {
            done();
            return;
          }
          done();
          set({ wsConnected: true, sessionState: "connected", error: null });
          try {
            ws.send(
              JSON.stringify({
                type: "session.config",
                provider,
                ...(settings?.config?.voiceId
                  ? { voice: settings.config.voiceId }
                  : {}),
              }),
            );
          } catch {
            // @ignore-catch 发送配置失败由连接错误处理接管
          }
          if (realtimePingTimer) clearInterval(realtimePingTimer);
          realtimePingTimer = setInterval(() => {
            if (ws.readyState !== 1) return;
            try {
              ws.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
            } catch {
              // @ignore-catch 心跳发送失败忽略，等待连接关闭重连
            }
          }, 25000);
          void (async () => {
            const mediaDevices =
              typeof navigator !== "undefined"
                ? navigator.mediaDevices
                : undefined;
            if (!mediaDevices?.getUserMedia) return;
            try {
              const stream = await mediaDevices.getUserMedia({ audio: true });
              if (realtimeWs !== ws) {
                stopStreamTracks(stream);
                return;
              }
              realtimeMicStream = stream;
              realtimePcmHandle = await startPcmCollector(stream, {
                sampleRate: 16000,
                stopTracks: true,
                onPcm: (pcm) => {
                  if (ws.readyState !== 1) return;
                  try {
                    ws.send(
                      JSON.stringify({
                        type: "audio.append",
                        data: bytesToBase64(pcm),
                      }),
                    );
                  } catch {
                    // @ignore-catch 麦克风音频发送失败不中断会话
                  }
                },
              });
            } catch (e) {
              // @ignore-catch 麦克风权限/采集失败时明确报错并断开
              handleClientError(
                e,
                { module: "stores:voiceStore", action: "realtimeMic" },
                "warn",
              );
              set({
                error: e instanceof Error ? e.message : "麦克风不可用或未授权",
              });
              get().disconnectWebSocket();
            }
          })();
        };
        ws.onmessage = (event: MessageEvent) =>
          handleRealtimeMessage(event.data, ws);
        ws.onerror = () => {
          if (realtimeWs !== ws) return;
          set({
            wsConnected: false,
            sessionState: "error",
            error: "实时语音连接失败",
            // #2751：异常关闭同样复位录音/播放状态
            isRecording: false,
            isProcessing: false,
            isPlaying: false,
            audioLevel: 0,
          });
          done();
        };
        ws.onclose = () => {
          if (realtimeWs === ws) {
            realtimeWs = null;
            stopRealtimeMedia();
            set({
              wsConnected: false,
              sessionState: get().sessionState === "error" ? "error" : "idle",
              isPlaying: false,
              // #2751：WS 非主动/异常关闭后麦克风采集已停，复位 isRecording 避免 UI 假聆听
              isRecording: false,
              isProcessing: false,
              audioLevel: 0,
            });
          }
          done();
        };
      });
    },

    disconnectWebSocket: () => {
      stopRealtimeMedia();
      if (realtimeWs) {
        const ws = realtimeWs;
        realtimeWs = null;
        try {
          ws.onclose = null;
          ws.onerror = null;
          ws.close(1000, "client disconnect");
        } catch {
          // @ignore-catch 连接关闭失败忽略
        }
      }
      set({
        wsConnected: false,
        sessionState: "idle",
        isPlaying: false,
        // #2751：主动断开连接同样复位录音/处理/音量状态
        isRecording: false,
        isProcessing: false,
        audioLevel: 0,
      });
    },

    startRecording: async () => {
      set({ isRecording: true, error: null, audioLevel: 0 });
      try {
        if (!get().wsConnected) {
          await get().connectWebSocket();
        }
        // issue #2058：实时 WS 连接失败时不得继续创建会话/标记 active
        if (!get().wsConnected) {
          throw new Error("实时语音连接失败");
        }

        const session = await voiceService.startSession();
        set({ currentSession: session, sessionState: "active", error: null });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "startRecording" },
          "warn",
        );
        set({
          error: e instanceof Error ? e.message : "开始录音失败",
          isRecording: false,
        });
      }
    },

    stopRecording: async () => {
      const { currentSession } = get();
      if (!currentSession) {
        set({ isRecording: false });
        return;
      }
      set({ isRecording: false, isProcessing: true });
      try {
        await voiceService.endSession(currentSession.id);
        set({ currentSession: null });

        get().disconnectWebSocket();
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "stopRecording" },
          "warn",
        );
        set({ error: e instanceof Error ? e.message : "停止录音失败" });
      } finally {
        set({ isProcessing: false });

        const { wakeWordEnabled } = get();
        if (wakeWordEnabled) {
          set({ wakeWordListening: true, wakeWordTriggered: null });
        }
      }
    },

    playResponse: async (audioUrl) => {
      let audio: HTMLAudioElement | null = null;
      try {
        // 新播放替换旧播放：先停止旧 Audio，避免叠加播放
        if (currentAudio) {
          currentAudio.pause();
          currentAudio.src = "";
          currentAudio = null;
        }
        set({ isPlaying: true, error: null });
        const nextAudio = new Audio(audioUrl);
        audio = nextAudio;
        currentAudio = nextAudio;
        nextAudio.onended = () => {
          if (currentAudio !== nextAudio) return;
          currentAudio = null;
          set({ isPlaying: false });
        };
        nextAudio.onerror = () => {
          if (currentAudio !== nextAudio) return;
          currentAudio = null;
          set({ isPlaying: false, error: "音频播放失败" });
        };
        await nextAudio.play();
      } catch (e) {
        // 仅当前音频失败才更新状态；被替换/停止的旧音频异常不得污染新播放
        if (currentAudio !== audio) return;
        currentAudio = null;
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "playResponse" },
          "warn",
        );
        set({ isPlaying: false, error: "音频播放失败" });
      }
    },

    stopPlayback: () => {
      if (currentAudio) {
        currentAudio.pause();
        currentAudio.src = "";
        currentAudio = null;
      }
      set({ isPlaying: false });
    },

    clearError: () => set({ error: null }),

    translateSubtitle: async (text) => {
      const config = get().settings?.config;
      if (!config?.subtitleAutoTranslate) {
        subtitleTranslationSeq++;
        set({
          translatedText: "",
          subtitleTargetLang: null,
          translationError: null,
          translationStatus: "idle",
        });
        return;
      }
      const targetLang = config.outputLanguage || "zh-CN";
      if (!text.trim()) {
        subtitleTranslationSeq++;
        set({
          translatedText: "",
          subtitleTargetLang: targetLang,
          translationError: null,
          translationStatus: "idle",
        });
        return;
      }
      const seq = ++subtitleTranslationSeq;
      set({
        translatedText: "",
        subtitleTargetLang: targetLang,
        translationError: null,
        translationStatus: "translating",
      });
      try {
        const result = await translateSubtitleText(text, targetLang, "auto");
        if (seq !== subtitleTranslationSeq) return;
        set({
          translatedText: result.translatedText,
          translationError: null,
          translationStatus: "done",
        });
      } catch (err) {
        if (seq !== subtitleTranslationSeq) return;
        set({
          translatedText: "",
          translationError:
            err instanceof Error && err.message
              ? err.message
              : i18n.t("voice.subtitleTranslateFailed"),
          translationStatus: "error",
        });
      }
    },

    resetSubtitleTranslation: () => {
      subtitleTranslationSeq++;
      set({
        translatedText: "",
        subtitleTargetLang: null,
        translationError: null,
        translationStatus: "idle",
      });
    },

    // ---- Wake Word Actions ----
    toggleWakeWord: async () => {
      if (get().wakeWordEnabled) {
        stopWakeCapture();
        get().disconnectWakeWordWebSocket();
        try {
          await voiceService.wakeStop();
        } catch (e) {
          // @ignore-catch 停止请求失败仍必须释放本地状态
          handleClientError(
            e,
            { module: "stores:voiceStore", action: "wakeStop" },
            "warn",
          );
          set({
            error: e instanceof Error ? e.message : "停止唤醒监听失败",
          });
        }
        set({
          wakeWordEnabled: false,
          wakeWordListening: false,
          wakeWordTriggered: null,
          wakeWsConnected: false,
        });
        return;
      }

      set({ error: null });
      const mediaDevices =
        typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
      if (!mediaDevices?.getUserMedia) {
        set({
          wakeWordEnabled: false,
          wakeWordListening: false,
          wakeWordTriggered: null,
          error: "麦克风不可用或未授权，无法开启唤醒词监听",
        });
        return;
      }
      let stream: MediaStream;
      try {
        stream = await mediaDevices.getUserMedia({ audio: true });
      } catch (e) {
        // @ignore-catch 麦克风权限失败必须保持关闭状态并报错
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "wakeMic" },
          "warn",
        );
        set({
          wakeWordEnabled: false,
          wakeWordListening: false,
          wakeWordTriggered: null,
          error: e instanceof Error ? e.message : "麦克风不可用或未授权",
        });
        return;
      }
      wakeMicStream = stream;

      await get().connectWakeWordWebSocket();
      if (!get().wakeWsConnected) {
        stopWakeCapture();
        set({
          wakeWordEnabled: false,
          wakeWordListening: false,
          wakeWordTriggered: null,
          error: get().error ?? "唤醒 WebSocket 连接失败",
        });
        return;
      }
      try {
        wakePcmHandle = await startPcmCollector(stream, {
          sampleRate: 16000,
          stopTracks: true,
          onPcm: (pcm) => {
            if (!wakeWs || wakeWs.readyState !== 1) return;
            try {
              wakeWs.send(pcm);
            } catch {
              // @ignore-catch 音频帧发送失败不中断采集
            }
          },
        });
      } catch (e) {
        // @ignore-catch 采集器启动失败清理并报错
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "wakeCollector" },
          "warn",
        );
        get().disconnectWakeWordWebSocket();
        set({
          wakeWordEnabled: false,
          wakeWordListening: false,
          error: e instanceof Error ? e.message : "唤醒音频采集启动失败",
        });
        return;
      }
      try {
        const triggers = get().wakeWordTriggers;
        await voiceService.wakeStart(
          triggers.length > 0 ? triggers : undefined,
        );
      } catch (e) {
        // @ignore-catch 后端启动失败释放采集/连接并保持关闭
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "wakeStart" },
          "warn",
        );
        stopWakeCapture();
        get().disconnectWakeWordWebSocket();
        try {
          await voiceService.wakeStop();
        } catch {
          // @ignore-catch 清理失败忽略
        }
        set({
          wakeWordEnabled: false,
          wakeWordListening: false,
          wakeWordTriggered: null,
          error: e instanceof Error ? e.message : "启动唤醒词监听失败",
        });
        return;
      }
      set({
        wakeWordEnabled: true,
        wakeWordListening: true,
        wakeWordTriggered: null,
        wakeWsConnected: true,
        error: null,
      });
    },

    setWakeWordTriggers: async (triggers) => {
      set({ wakeWordTriggers: triggers });
      const { settings } = get();
      if (!settings) return;
      const existing = new Map(
        (settings.wakeWords ?? []).map((word) => [word.phrase, word]),
      );
      const wakeWords = triggers.map((phrase, index) => {
        const prev = existing.get(phrase);
        return (
          prev ?? {
            id: `wake-${Date.now()}-${index}`,
            phrase,
            sensitivity: 0.5,
            enabled: true,
          }
        );
      });
      await get().updateSettings({ wakeWords });
      if (
        get().wakeWordEnabled &&
        get().wakeWordListening &&
        triggers.length > 0
      ) {
        try {
          await voiceService.wakeStart(triggers);
        } catch (e) {
          // @ignore-catch 同步触发词失败时保持当前监听并提示
          handleClientError(
            e,
            { module: "stores:voiceStore", action: "wakeSyncTriggers" },
            "warn",
          );
          set({
            error: e instanceof Error ? e.message : "同步唤醒词失败",
          });
        }
      }
    },

    connectWakeWordWebSocket: async () => {
      if (wakeWs && (wakeWs.readyState === 0 || wakeWs.readyState === 1)) {
        if (wakeWs.readyState === 1) set({ wakeWsConnected: true });
        return;
      }
      set({ error: null });
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          `${voiceWsBaseUrl()}/wake`,
          buildVoiceWsSubProtocols(),
        );
      } catch (e) {
        // @ignore-catch 构造失败时如实报错
        set({
          wakeWsConnected: false,
          wakeWordListening: false,
          error: e instanceof Error ? e.message : "唤醒 WebSocket 连接失败",
        });
        return;
      }
      wakeWs = ws;
      set({ wakeWsConnected: false });
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = (): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          if (ws.readyState === 0) {
            // issue #2033：意外超时同样释放本地采集并关闭启用状态
            if (wakeWs === ws) wakeWs = null;
            stopWakeCapture();
            set({
              wakeWsConnected: false,
              wakeWordListening: false,
              wakeWordEnabled: false,
              error: "唤醒 WebSocket 连接超时",
            });
            try {
              ws.close();
            } catch {
              // @ignore-catch 超时清理关闭失败忽略
            }
            done();
          }
        }, 10000);
        ws.onopen = () => {
          if (wakeWs !== ws) {
            done();
            return;
          }
          done();
          set({ wakeWsConnected: true, error: null });
        };
        ws.onmessage = (event: MessageEvent) =>
          handleWakeMessage(event.data, ws);
        ws.onerror = () => {
          if (wakeWs !== ws) return;
          stopWakeCapture();
          set({
            wakeWsConnected: false,
            wakeWordListening: false,
            wakeWordEnabled: false,
            error: "唤醒 WebSocket 连接失败",
          });
          done();
        };
        ws.onclose = () => {
          if (wakeWs === ws) {
            wakeWs = null;
            // issue #2033：意外断开必须停止麦克风采集并复位 enabled
            stopWakeCapture();
            set({
              wakeWsConnected: false,
              wakeWordListening: false,
              wakeWordEnabled: false,
            });
          }
          done();
        };
      });
    },

    disconnectWakeWordWebSocket: () => {
      stopWakeCapture();
      if (wakeWs) {
        const ws = wakeWs;
        wakeWs = null;
        try {
          ws.onclose = null;
          ws.onerror = null;
          ws.close(1000, "client disconnect");
        } catch {
          // @ignore-catch 唤醒 WS 关闭失败忽略
        }
      }
      set({ wakeWsConnected: false, wakeWordListening: false });
    },

    // ---- TTS Actions ----
    loadTTSProviders: async () => {
      try {
        const providers = await voiceService.getTTSProviders();
        set({ ttsProviders: providers });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "loadTTSProviders" },
          "warn",
        );
      }
    },

    loadTTSVoices: async (provider) => {
      try {
        const voices = await voiceService.getVoices(provider);
        set({ ttsVoices: voices });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "loadTTSVoices" },
          "warn",
        );
      }
    },

    checkTTSHealth: async () => {
      const health = await voiceService.checkTTSHealth();
      set({ ttsHealth: health });
    },
  };
});
