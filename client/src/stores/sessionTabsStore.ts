import { create } from "zustand";
import {
  closeSessionTab,
  ensureSideChatTabs,
  upsertSessionTab,
  type SessionTab,
} from "../utils/sessionTabsModel";

interface SessionTabsState {
  tabs: SessionTab[];
  upsertTab: (tab: SessionTab) => void;
  ensureSideChatTabs: (input: {
    child: { id: string; title: string; parentSessionId?: string };
    parent?: { id: string; title: string };
  }) => void;
  /** 关闭标签；若关闭的是当前会话则返回应切换到的标签 id */
  closeTab: (
    sessionId: string,
    activeSessionId: string | undefined
  ) => string | undefined;
  setTabs: (tabs: SessionTab[]) => void;
}

export const useSessionTabsStore = create<SessionTabsState>()((set, get) => ({
  tabs: [],
  upsertTab: (tab) => set({ tabs: upsertSessionTab(get().tabs, tab) }),
  ensureSideChatTabs: (input) =>
    set({ tabs: ensureSideChatTabs(get().tabs, input) }),
  closeTab: (sessionId, activeSessionId) => {
    const result = closeSessionTab(get().tabs, sessionId, activeSessionId);
    set({ tabs: result.tabs });
    return result.nextActiveSessionId;
  },
  setTabs: (tabs) => set({ tabs: [...tabs] }),
}));

export function resetSessionTabsForTest(): void {
  useSessionTabsStore.setState({ tabs: [] });
}
