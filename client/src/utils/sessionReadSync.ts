/**
 * 2026-12-28 Issue #1723：活跃会话自动已读标记（阅读期间新消息/流式结束后 markRead）。
 */
export interface ActiveReadMarkerInput {
  sessionId?: string | null;
  lastMessageId?: string | null;
  isStreaming: boolean;
  /** 2026-12-28 Issue #1738：临时会话无后端持久化记录，不触发 markRead */
  isTemporary?: boolean;
  /** 2026-12-28 Issue #1750：切换会话进行中不触发，待切换稳定后统一触发一次 */
  isSwitching?: boolean;
}

export interface ActiveReadMarkerResult {
  marker: string | null;
  shouldMarkRead: boolean;
}

export function nextActiveReadMarker(
  previousMarker: string | null,
  input: ActiveReadMarkerInput
): ActiveReadMarkerResult {
  if (
    !input.sessionId ||
    input.isStreaming ||
    input.isTemporary ||
    input.isSwitching
  ) {
    return { marker: null, shouldMarkRead: false };
  }
  const marker = `${input.sessionId}:${input.lastMessageId ?? ""}`;
  return {
    marker,
    shouldMarkRead: previousMarker !== marker,
  };
}
