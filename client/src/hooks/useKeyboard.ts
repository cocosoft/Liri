import { useEffect, useCallback } from "react";
import i18n from "@/i18n";
import { APP_EVENTS } from "@/constants/events";
import { useChatStore } from "../stores/chat";
import { useSessionStore } from "../stores/sessionStore";
import { useNavigationStore } from "../stores/navigationStore";
import { buildNewSessionTitle } from "../components/ChatArea/sessionHistorySidebarModel";
// G8（2026-11-14）：全局悬浮窗（Tauri WebviewWindow；浏览器环境 no-op）
import { openFloatingWindow } from "@/lib/floatingWindow";

const shortcutMap: Record<
  string,
  { key: string; ctrl?: boolean; shift?: boolean; alt?: boolean }
> = {
  // D-j：Ctrl+Shift+N 让给全局速记，新建会话改 Ctrl+Alt+N
  "new-session": { key: "n", ctrl: true, alt: true },
  "quick-note": { key: "n", ctrl: true, shift: true },
  "clear-messages": { key: "l", ctrl: true },
  "toggle-dashboard": { key: "d", ctrl: true, shift: true },
  "toggle-settings": { key: ",", ctrl: true },
  "focus-input": { key: "i", ctrl: true },
  "show-help": { key: "/", ctrl: true },
  "stop-generation": { key: "s", ctrl: true, shift: true },
};

export type ShortcutAction =
  | "new-session"
  | "quick-note"
  | "clear-messages"
  | "toggle-dashboard"
  | "toggle-settings"
  | "focus-input"
  | "show-help"
  | "stop-generation";

export function useKeyboard() {
  const { clearSessionMessages } = useChatStore();
  const { createSession, sessions } = useSessionStore();
  const { activePage, setActivePage } = useNavigationStore();

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        if (e.key === "Escape") {
          (e.target as HTMLElement).blur();
          e.preventDefault();
        }
        if (!e.ctrlKey && !e.metaKey) return;
      }

      const isCtrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      // Ctrl+Shift+N：全局速记浮层（D-j；App 层监听 open-quick-note 事件）
      if (isCtrl && e.shiftKey && key === shortcutMap["quick-note"].key) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent(APP_EVENTS.openQuickNote));
        return;
      }

      // G8（2026-11-14）：Ctrl+Shift+F 打开/聚焦全局悬浮窗（非 Tauri 环境为安全 no-op）
      if (isCtrl && e.shiftKey && key === "f") {
        e.preventDefault();
        void openFloatingWindow();
        return;
      }

      if (
        isCtrl &&
        e.altKey &&
        !e.shiftKey &&
        key === shortcutMap["new-session"].key
      ) {
        e.preventDefault();
        // W1 修复：createChatSession 失败已在其内部 toast + 记录，
        // 这里无需重复处理，仅防止未 await 产生 unhandledRejection
        createSession(
          buildNewSessionTitle(
            (key, options) => i18n.t(key, options),
            (sessions as Array<{ title?: string }>).map((s) => s.title),
          ),
        ).catch(() => {});
        setActivePage("chat");
        return;
      }

      if (isCtrl && !e.shiftKey && key === shortcutMap["clear-messages"].key) {
        e.preventDefault();
        // R-A 修复：同步清空后端，避免切回会话"消息复活"
        void clearSessionMessages();
        return;
      }

      if (isCtrl && e.shiftKey && key === shortcutMap["toggle-dashboard"].key) {
        e.preventDefault();
        setActivePage(activePage === "dashboard" ? "chat" : "dashboard");
        return;
      }

      if (isCtrl && !e.shiftKey && key === shortcutMap["toggle-settings"].key) {
        e.preventDefault();
        const btn = document.querySelector(
          `[title="${i18n.t("nav.settings")}"]`,
        ) as HTMLButtonElement;
        btn?.click();
        return;
      }

      if (isCtrl && !e.shiftKey && key === shortcutMap["focus-input"].key) {
        e.preventDefault();
        const textarea = document.querySelector(
          "textarea",
        ) as HTMLTextAreaElement;
        textarea?.focus();
        return;
      }

      if (isCtrl && !e.shiftKey && key === shortcutMap["show-help"].key) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent(APP_EVENTS.toggleShortcutHelp));
        return;
      }

      // Ctrl+Shift+S：停止生成
      if (isCtrl && e.shiftKey && key === shortcutMap["stop-generation"].key) {
        e.preventDefault();
        useChatStore.getState().stopMessage();
        return;
      }
    },
    [
      clearSessionMessages,
      createSession,
      sessions.length,
      activePage,
      setActivePage,
    ],
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);
}
