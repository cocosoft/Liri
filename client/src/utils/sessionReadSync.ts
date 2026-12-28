/**
 * 2026-12-28 Issue #1723：活跃会话自动已读标记（阅读期间新消息/流式结束后 markRead）。
 */
export interface ActiveReadMarkerInput {
  sessionId?: string | null;
  lastMessageId?: string | null;
  isStreaming: boolean;
}

export interface ActiveReadMarkerResult {
  marker: string | null;
  shouldMarkRead: boolean;
}

export function nextActiveReadMarker(
  previousMarker: string | null,
  input: ActiveReadMarkerInput
): ActiveReadMarkerResult {
  if (!input.sessionId || input.isStreaming) {
    return { marker: null, shouldMarkRead: false };
  }
  const marker = `${input.sessionId}:${input.lastMessageId ?? ""}`;
  return {
    marker,
    shouldMarkRead: previousMarker !== marker,
  };
}
