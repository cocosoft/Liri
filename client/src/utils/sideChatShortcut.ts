export interface SideChatShortcutEventLike {
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  key: string;
}

/** 2026-12-27 Issue #524（对标 DSH sidechat.new）：Ctrl+Alt+S / Meta+Alt+S */
export function isSideChatShortcut(
  event: SideChatShortcutEventLike
): boolean {
  return (
    Boolean(event.altKey) &&
    (Boolean(event.ctrlKey) || Boolean(event.metaKey)) &&
    !event.shiftKey &&
    event.key.toLowerCase() === "s"
  );
}
