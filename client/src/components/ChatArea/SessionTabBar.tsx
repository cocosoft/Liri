import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../stores/sessionStore";
import { useSessionTabsStore } from "../../stores/sessionTabsStore";
import { sessionService } from "../../services/sessionService";
import { sseService } from "../../services/sseService";
import { handleClientError } from "../../utils/handleError";
import { toastError } from "../../stores/toastStore";

/**
 * 2026-12-27（Phase 38 / Issue #55）：sidechat 独立标签条。
 * 当前会话为 sidechat 时自动补齐父会话标签与侧会话标签，支持快速切换/关闭。
 */
export default function SessionTabBar() {
  const { t } = useTranslation();
  const tabs = useSessionTabsStore((s) => s.tabs);
  const ensureTabs = useSessionTabsStore((s) => s.ensureSideChatTabs);
  const closeTab = useSessionTabsStore((s) => s.closeTab);
  const currentSession = useSessionStore((s) => s.currentSession);
  const sessions = useSessionStore((s) => s.sessions);
  const switchSession = useSessionStore((s) => s.switchSession);

  const currentId = currentSession?.id;
  const currentTitle = currentSession?.title;
  const currentSideChat = currentSession?.sideChat === true;
  const parentSessionId = currentSession?.parentSessionId;

  useEffect(() => {
    if (!currentId || !currentSideChat || !parentSessionId) return;
    const parent = sessions.find((s) => s.id === parentSessionId);
    ensureTabs({
      child: {
        id: currentId,
        title: currentTitle || currentId,
        parentSessionId,
      },
      parent: {
        id: parentSessionId,
        title: parent?.title || parentSessionId,
      },
    });
  }, [
    currentId,
    currentTitle,
    currentSideChat,
    parentSessionId,
    sessions,
    ensureTabs,
  ]);

  // 2026-12-27 Issue #1224：会话删除/清空后清理持久化标签，避免残留失效标签
  useEffect(() => {
    const onDeleted = (data: unknown): void => {
      const id = (data as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || id.length === 0) return;
      const state = useSessionTabsStore.getState();
      const next = state.tabs.filter((tab) => tab.sessionId !== id);
      if (next.length !== state.tabs.length) state.setTabs(next);
    };
    const onCleared = (): void => {
      const state = useSessionTabsStore.getState();
      if (state.tabs.length > 0) state.setTabs([]);
    };
    // 2026-12-28 Issue #1693（对标 DSH 归档关闭已打开 tab）：归档广播移除对应标签；
    // 当前 sidechat 归档时回退父会话。取消归档（archivedAt=null）与其它元数据广播忽略。
    const onArchived = (data: unknown): void => {
      const payload = data as { id?: unknown; archivedAt?: unknown } | null;
      const id = payload?.id;
      const archivedAt = payload?.archivedAt;
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        typeof archivedAt !== "string" ||
        archivedAt.length === 0
      ) {
        return;
      }
      const state = useSessionTabsStore.getState();
      const closing = state.tabs.find((tab) => tab.sessionId === id);
      if (!closing) return;
      const remainingTabs = state.tabs.filter((tab) => tab.sessionId !== id);
      state.setTabs(remainingTabs);
      const sessionStore = useSessionStore.getState();
      if (sessionStore.currentSession?.id === id) {
        // issue #1980：普通会话归档时也必须离开已归档会话；sidechat 回退父会话
        if (closing.kind === "sidechat" && closing.parentSessionId) {
          void sessionStore.switchSession(closing.parentSessionId);
        } else if (remainingTabs[0]) {
          void sessionStore.switchSession(remainingTabs[0].sessionId);
        } else {
          void sessionStore.loadSessions().then(() => {
            const next = useSessionStore.getState();
            if (next.currentSession?.id !== id) return;
            const candidate = next.sessions.find(
              (s) =>
                s.id !== id &&
                !(s as unknown as { archivedAt?: unknown }).archivedAt,
            );
            if (candidate) void next.switchSession(candidate.id);
          });
        }
      }
    };
    sseService.on("session:deleted", onDeleted);
    sseService.on("session:cleared", onCleared);
    sseService.on("session:meta_updated", onArchived);
    return () => {
      sseService.off("session:deleted", onDeleted);
      sseService.off("session:cleared", onCleared);
      sseService.off("session:meta_updated", onArchived);
    };
  }, []);

  if (tabs.length === 0) return null;

  return (
    <div
      data-testid="session-tab-bar"
      aria-label={t("chat.sessionTabBarLabel", "会话标签")}
      className="flex items-center gap-1 px-3 py-1 border-b border-gray-200 dark:border-gray-700 bg-gray-100/70 dark:bg-gray-800/70 overflow-x-auto shrink-0"
    >
      {tabs.map((tab) => {
        const liveTitle =
          sessions.find((s) => s.id === tab.sessionId)?.title ||
          tab.title ||
          tab.sessionId;
        const active = currentId === tab.sessionId;
        return (
          <div
            key={tab.sessionId}
            className={`flex items-center rounded-md text-[11px] border ${
              active
                ? "bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-100"
                : "bg-transparent border-transparent text-gray-500 dark:text-gray-400 hover:bg-gray-200/70 dark:hover:bg-gray-700/60"
            }`}
          >
            <button
              type="button"
              data-testid={`session-tab-${tab.sessionId}`}
              onClick={() => {
                if (!active) void switchSession(tab.sessionId);
              }}
              className="px-2 py-1 max-w-[180px] truncate"
              title={liveTitle}
            >
              {tab.kind === "sidechat" ? "💬 " : "# "}
              {liveTitle}
            </button>
            <button
              type="button"
              data-testid={`session-tab-close-${tab.sessionId}`}
              aria-label={t("chat.sessionTabClose", "关闭标签")}
              onClick={(event) => {
                event.stopPropagation();
                const closingTab = tabs.find(
                  (item) => item.sessionId === tab.sessionId,
                );
                const next = closeTab(tab.sessionId, currentId);
                // 2026-12-27 Issue #388（对标 DSH archiveUnused）：关闭未使用空白
                // sidechat tab 时静默归档；已使用侧会话只关 tab、历史保留。
                if (closingTab?.kind === "sidechat") {
                  void sessionService
                    .archiveUnusedSideChat(tab.sessionId)
                    .then((result) => {
                      if (result.archived) {
                        void useSessionStore.getState().loadSessions();
                      }
                    })
                    .catch((err) => {
                      // issue #2056：归档失败必须给用户可见提示
                      toastError(
                        err instanceof Error ? err : new Error(String(err)),
                      );
                      handleClientError(
                        err,
                        {
                          module: "components:session-tab-bar",
                          action: "archiveUnusedSideChat",
                        },
                        "warn",
                      );
                    });
                }
                if (next) void switchSession(next);
              }}
              className="px-1 py-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
