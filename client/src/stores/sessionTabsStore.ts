import { create } from "zustand";
import {
  closeSessionTab,
  ensureSideChatTabs,
  parsePersistedSessionTabs,
  serializeSessionTabs,
  SESSION_TABS_STORAGE_KEY,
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

export function readPersistedSessionTabs(): SessionTab[] {
  try {
    if (typeof localStorage === "undefined") return [];
    return parsePersistedSessionTabs(
      localStorage.getItem(SESSION_TABS_STORAGE_KEY)
    );
  } catch {
    // @ignore-catch — localStorage 不可用时按无标签回退
    return [];
  }
}

function persistSessionTabs(tabs: readonly SessionTab[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      SESSION_TABS_STORAGE_KEY,
      serializeSessionTabs(tabs)
    );
  } catch {
    // @ignore-catch — localStorage 写入失败不影响标签条内存使用
  }
}

export const useSessionTabsStore = create<SessionTabsState>()((set, get) => ({
  tabs: readPersistedSessionTabs(),
  upsertTab: (tab) => {
    const tabs = upsertSessionTab(get().tabs, tab);
    persistSessionTabs(tabs);
    set({ tabs });
  },
  ensureSideChatTabs: (input) => {
    const tabs = ensureSideChatTabs(get().tabs, input);
    persistSessionTabs(tabs);
    set({ tabs });
  },
  closeTab: (sessionId, activeSessionId) => {
    const result = closeSessionTab(get().tabs, sessionId, activeSessionId);
    persistSessionTabs(result.tabs);
    set({ tabs: result.tabs });
    return result.nextActiveSessionId;
  },
  setTabs: (tabs) => {
    persistSessionTabs(tabs);
    set({ tabs: [...tabs] });
  },
}));

export function resetSessionTabsForTest(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(SESSION_TABS_STORAGE_KEY);
    }
  } catch {
    // @ignore-catch — 测试清理 localStorage 失败不影响断言
  }
  useSessionTabsStore.setState({ tabs: [] });
}
