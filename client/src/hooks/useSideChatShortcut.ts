import { useEffect } from "react";
import { useSessionStore } from "../stores/sessionStore";
import { executeSideChatSlashCommand } from "../utils/sideChatCommand";
import { isSideChatShortcut } from "../utils/sideChatShortcut";

/**
 * 2026-12-27 Issue #524（对标 DSH sidechat.new）：
 * 全局快捷键 Ctrl+Alt+S（Windows/Linux）/ Meta+Alt+S（macOS）从当前会话创建侧边对话。
 */
export function useSideChatShortcut(): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.defaultPrevented ||
        event.isComposing ||
        !isSideChatShortcut(event)
      ) {
        return;
      }
      const session = useSessionStore.getState().currentSession;
      if (!session) return;
      event.preventDefault();
      void executeSideChatSlashCommand(session);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
