/**
 * Phase 1：按 sessionId 分桶的本地运行时状态。
 *
 * 与 `sessionControlStore`（daemon 权威控制态）互补：这里记录本页对该会话流的
 * 本地接入态与实时中间状态（streamingStatus / executionPhase / error），
 * 后台会话的更新不再依赖全局单切片字段。
 */
import { create } from "zustand";

export interface SessionExecutionPhase {
  phase:
    | "analyzing"
    | "designing"
    | "implementing"
    | "verifying"
    | "presenting"
    | null;
  progress: number;
  description: string;
}

export interface SessionRuntimeBucket {
  isStreaming: boolean;
  isSending: boolean;
  streamingStatus: string;
  executionPhase: SessionExecutionPhase | null;
  error: string | null;
  errorCode: string | null;
  updatedAt: number;
}

export type SessionRuntimePatch = Partial<
  Omit<SessionRuntimeBucket, "updatedAt">
>;

interface SessionRuntimeState {
  runtimes: Record<string, SessionRuntimeBucket>;
  patchRuntime: (sessionId: string, patch: SessionRuntimePatch) => void;
  clearRuntime: (sessionId: string) => void;
  reset: () => void;
}

const EMPTY_RUNTIME: Omit<SessionRuntimeBucket, "updatedAt"> = {
  isStreaming: false,
  isSending: false,
  streamingStatus: "",
  executionPhase: null,
  error: null,
  errorCode: null,
};

export const useSessionRuntimeStore = create<SessionRuntimeState>((set) => ({
  runtimes: {},

  patchRuntime: (sessionId, patch) => {
    if (!sessionId) return;
    set((state) => {
      const prev = state.runtimes[sessionId];
      const base: Omit<SessionRuntimeBucket, "updatedAt"> = prev
        ? {
            isStreaming: prev.isStreaming,
            isSending: prev.isSending,
            streamingStatus: prev.streamingStatus,
            executionPhase: prev.executionPhase,
            error: prev.error,
            errorCode: prev.errorCode,
          }
        : EMPTY_RUNTIME;
      return {
        runtimes: {
          ...state.runtimes,
          [sessionId]: {
            ...base,
            ...patch,
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  clearRuntime: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.runtimes)) return state;
      const next = { ...state.runtimes };
      delete next[sessionId];
      return { runtimes: next };
    }),

  reset: () => set({ runtimes: {} }),
}));

export function selectSessionRuntime(
  runtimes: Record<string, SessionRuntimeBucket>,
  sessionId?: string | null,
): SessionRuntimeBucket | undefined {
  return sessionId ? runtimes[sessionId] : undefined;
}
