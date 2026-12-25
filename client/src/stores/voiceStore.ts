/**
 * Voice Store — 独立 Zustand Store
 *
 * 语音设置、录制、WebSocket、字幕、唤醒词、TTS 全部合并为一个 Store。
 * 原状态从 appStore 迁出，现已为真实独立 Store。
 */

import { create } from "zustand";
import {
  voiceService,
  connectVoiceWebSocket,
  disconnectVoiceWebSocket,
  onVoiceStateChange,
  onVoiceDisconnect,
  connectWakeWordWebSocket,
  disconnectWakeWordWebSocket,
  onWakeWordDetected,
  onWakeDisconnect,
  type VoiceSettings,
  type VoiceSession,
} from "../services/voiceService";
import { handleClientError } from "@/utils/handleError";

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
  subtitleHistory: SubtitleEntry[];
  subtitleStatus: "idle" | "listening" | "processing" | "done";

  // ---- Wake Word ----
  wakeWordEnabled: boolean;
  wakeWordTriggers: string[];
  wakeWordListening: boolean;
  wakeWordTriggered: string | null;
  wakeWsConnected: boolean;

  // ---- TTS ----
  ttsProviders: string[];
  ttsVoices: { id: string; name: string; language: string }[];
  ttsHealth: { status: string; message?: string };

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

  toggleWakeWord: () => Promise<void>;
  setWakeWordTriggers: (triggers: string[]) => Promise<void>;
  connectWakeWordWebSocket: () => Promise<void>;
  disconnectWakeWordWebSocket: () => void;

  loadTTSProviders: () => Promise<void>;
  loadTTSVoices: (provider: string) => Promise<void>;
  checkTTSHealth: () => Promise<void>;
}

let voiceCallbacksRegistered = false;
/** 当前播放的 TTS 音频（供 stopPlayback / 连播替换真正停止旧音频） */
let currentAudio: HTMLAudioElement | null = null;

/** 注册一次性的语音状态变更回调（幂等） */
function ensureVoiceCallbacksRegistered(
  set: (partial: Partial<VoiceState>) => void,
) {
  if (voiceCallbacksRegistered) return;
  voiceCallbacksRegistered = true;

  onVoiceStateChange((state, _previous) => {
    set({ sessionState: state });

    if (state === "disconnected" || state === "error") {
      set({
        isRecording: false,
        isProcessing: false,
        currentSession: null,
      });
    }
  });

  onVoiceDisconnect(() => {
    set({
      wsConnected: false,
      sessionState: "idle",
      isRecording: false,
      isProcessing: false,
      currentSession: null,
    });
  });

  onWakeWordDetected((data) => {
    set({
      wakeWordTriggered: data.matchedTrigger,
      wakeWordListening: false,
    });
    // P0 止血：唤醒音频闭环/自动录音尚未接入；此处不再调用只建会话的 startRecording。
  });

  onWakeDisconnect(() => {
    set({ wakeWsConnected: false });
  });
}

export const useVoiceStore = create<VoiceState>((set, get) => {
  ensureVoiceCallbacksRegistered(set);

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
    subtitleHistory: [],
    subtitleStatus: "idle",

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
        set({ settings, error: null });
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
      try {
        await connectVoiceWebSocket();
        set({ wsConnected: true, sessionState: "connected" });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "connectWebSocket" },
          "warn",
        );
        set({ wsConnected: false });
      }
    },

    disconnectWebSocket: () => {
      disconnectVoiceWebSocket();
      set({ wsConnected: false, sessionState: "idle" });
    },

    startRecording: async () => {
      set({ isRecording: true, error: null, audioLevel: 0 });
      try {
        if (!get().wsConnected) {
          await get().connectWebSocket();
        }

        const session = await voiceService.startSession();
        set({ currentSession: session, sessionState: "active" });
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
      try {
        // 新播放替换旧播放：先停止旧 Audio，避免叠加播放
        if (currentAudio) {
          currentAudio.pause();
          currentAudio.src = "";
          currentAudio = null;
        }
        set({ isPlaying: true });
        const audio = new Audio(audioUrl);
        currentAudio = audio;
        audio.onended = () => {
          if (currentAudio === audio) currentAudio = null;
          set({ isPlaying: false });
        };
        audio.onerror = () => {
          if (currentAudio === audio) currentAudio = null;
          set({ isPlaying: false, error: "音频播放失败" });
        };
        await audio.play();
      } catch (e) {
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
      // P0 止血：仅保留本地配置展示，不触发后端 Wake start。
      set({ wakeWordTriggers: triggers, wakeWordListening: false });
    },

    connectWakeWordWebSocket: async () => {
      try {
        await connectWakeWordWebSocket();
        set({ wakeWsConnected: true });
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:voiceStore", action: "connectWakeWordWebSocket" },
          "warn",
        );
        set({ wakeWsConnected: false });
      }
    },

    disconnectWakeWordWebSocket: () => {
      disconnectWakeWordWebSocket(true);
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
