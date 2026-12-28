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

export const useVoiceStore = create<VoiceState>((set, get) => {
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
      // Phase 1.5 下线：生产 HTTP 服务未分发 /voice upgrade，不发起无效连接或假报 connected
      set({
        wsConnected: false,
        sessionState: "idle",
        error: "实时语音会话尚未接入（/voice WebSocket 未上线）",
      });
    },

    disconnectWebSocket: () => {
      set({ wsConnected: false, sessionState: "idle" });
    },

    startRecording: async () => {
      set({ isRecording: true, error: null, audioLevel: 0 });
      try {
        if (!get().wsConnected) {
          await get().connectWebSocket();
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
      // P0 止血：音频源尚未接入时不得假报监听，也不发起 /wake/start 或 /wake WS。
      get().disconnectWakeWordWebSocket();
      set({
        wakeWordEnabled: false,
        wakeWordListening: false,
        wakeWordTriggered: null,
        wakeWsConnected: false,
        error: "唤醒音频源尚未接入，暂不可用",
      });
    },

    setWakeWordTriggers: async (triggers) => {
      // P0 止血：仅同步配置展示，不触发后端 Wake start。
      set({ wakeWordTriggers: triggers, wakeWordListening: false });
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
    },

    connectWakeWordWebSocket: async () => {
      // Phase 1.5 下线：/wake 音频闭环未接入，不发起无效连接或假报 listening
      set({
        wakeWsConnected: false,
        wakeWordListening: false,
        error: "唤醒词音频源尚未接入（/wake WebSocket 未上线）",
      });
    },

    disconnectWakeWordWebSocket: () => {
      set({ wakeWsConnected: false });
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
