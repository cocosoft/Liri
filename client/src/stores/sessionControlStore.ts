/**
 * Phase 1：Host-wide `session/control` 的前端 per-session 分桶。
 *
 * 消费 `/v1/events` 的 `session:control` 帧：
 * - baseline：全量会话控制态快照；
 * - update：单会话增量（按 revision 单调合并，旧帧不覆盖新帧）；
 * - remove：会话删除。
 *
 * 侧栏/全局状态条从这里读取 daemon 权威运行态，不依赖本页是否持有本地流控制器。
 */
import { create } from "zustand";

export interface SessionControlEntry {
  sessionId: string;
  status: string | null;
  title?: string;
  updatedAt?: string | number;
  streaming: boolean;
  attachable: boolean;
  pendingApproval: boolean;
  runId?: string;
  lastSeq?: number;
  ended?: boolean;
  terminalStatus?: string;
  terminationReason?: string;
  revision: number;
}

export interface SessionControlFrame {
  frame?: "baseline" | "update" | "remove";
  /** daemon 本次启动的纪元；变化 ⇒ 旧 revision 作废，按全量快照重建 */
  epoch?: string;
  revision?: number;
  session?: SessionControlEntry;
  sessions?: SessionControlEntry[];
  sessionId?: string;
}

interface SessionControlState {
  sessions: Record<string, SessionControlEntry>;
  epoch: string | null;
  applyFrame: (frame: SessionControlFrame | Record<string, unknown>) => void;
  removeSession: (sessionId: string) => void;
  reset: () => void;
}

function normalizeEntry(
  raw: SessionControlEntry,
  fallbackRevision: number,
): SessionControlEntry | null {
  if (!raw || typeof raw.sessionId !== "string" || !raw.sessionId) return null;
  return {
    ...raw,
    status: typeof raw.status === "string" ? raw.status : null,
    streaming: raw.streaming === true,
    attachable: raw.attachable === true,
    pendingApproval: raw.pendingApproval === true,
    revision:
      typeof raw.revision === "number" ? raw.revision : fallbackRevision,
  };
}

function shouldApply(
  existing: SessionControlEntry | undefined,
  incoming: SessionControlEntry,
): boolean {
  if (!existing) return true;
  return incoming.revision >= existing.revision;
}

export const useSessionControlStore = create<SessionControlState>((set) => ({
  sessions: {},
  epoch: null,

  applyFrame: (input) => {
    const frame = input as SessionControlFrame;
    const fallbackRevision =
      typeof frame.revision === "number" ? frame.revision : 0;

    // daemon 重启后 epoch 变化：旧会话条目的 revision 来自上一个进程，必须先清空
    const frameEpoch =
      typeof frame.epoch === "string" && frame.epoch ? frame.epoch : null;
    if (frameEpoch) {
      set((state) => {
        if (state.epoch === frameEpoch) return state;
        return {
          epoch: frameEpoch,
          sessions: state.epoch ? {} : state.sessions,
        };
      });
    }

    if (frame.frame === "remove") {
      if (typeof frame.sessionId !== "string" || !frame.sessionId) return;
      set((state) => {
        if (!(frame.sessionId! in state.sessions)) return state;
        const next = { ...state.sessions };
        delete next[frame.sessionId!];
        return { sessions: next };
      });
      return;
    }

    if (frame.frame === "baseline" && Array.isArray(frame.sessions)) {
      set((state) => {
        const next = { ...state.sessions };
        const incomingIds = new Set<string>();
        for (const raw of frame.sessions!) {
          const entry = normalizeEntry(raw, fallbackRevision);
          if (!entry) continue;
          incomingIds.add(entry.sessionId);
          if (!shouldApply(next[entry.sessionId], entry)) continue;
          next[entry.sessionId] = entry;
        }
        // 重连/后端重启后 baseline 为全量快照：清掉不在快照中且无更新版本的陈旧条目
        for (const [sessionId, existing] of Object.entries(next)) {
          if (
            !incomingIds.has(sessionId) &&
            existing.revision <= fallbackRevision
          ) {
            delete next[sessionId];
          }
        }
        return { sessions: next };
      });
      return;
    }

    if (frame.frame === "update" && frame.session) {
      const entry = normalizeEntry(frame.session, fallbackRevision);
      if (!entry) return;
      set((state) => {
        if (!shouldApply(state.sessions[entry.sessionId], entry)) return state;
        return {
          sessions: { ...state.sessions, [entry.sessionId]: entry },
        };
      });
    }
  },

  removeSession: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.sessions)) return state;
      const next = { ...state.sessions };
      delete next[sessionId];
      return { sessions: next };
    }),

  reset: () => set({ sessions: {}, epoch: null }),
}));

export function selectSessionControl(
  sessions: Record<string, SessionControlEntry>,
  sessionId?: string | null,
): SessionControlEntry | undefined {
  return sessionId ? sessions[sessionId] : undefined;
}
