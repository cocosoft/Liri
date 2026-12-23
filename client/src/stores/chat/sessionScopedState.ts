/**
 * 前端会话级运行态选择器（阶段 P4，2026-12-22）。
 *
 * 多会话并行时，输入框/队列/流状态必须按当前 sid 计算，避免后台会话 A 的
 * isStreaming/isSending/messageQueue 串到当前会话 B 的输入区。
 */

export interface SessionQueueEntry {
  sessionId?: string;
}

export interface SessionRuntimeStateForSelectors {
  isSending?: boolean;
  isStreaming?: boolean;
  streamControllers?: Record<string, unknown>;
  pausedStreams?: Record<string, unknown>;
  activeStreamSessionId?: string | null;
  messages?: ReadonlyArray<{ session_id?: string }>;
}

function hasOwn(
  record: Record<string, unknown> | undefined,
  key: string,
): boolean {
  return Boolean(record && Object.prototype.hasOwnProperty.call(record, key));
}

function resolveSid(
  state: SessionRuntimeStateForSelectors,
  sessionId?: string | null,
): string | null {
  if (sessionId) return sessionId;
  const fromMessages = state.messages?.[0]?.session_id;
  return fromMessages || null;
}

export function selectSessionMessageQueue<T extends SessionQueueEntry>(
  queue: ReadonlyArray<T>,
  sessionId?: string | null,
): T[] {
  if (!sessionId) return [...queue];
  return queue.filter(
    (item) => !item.sessionId || item.sessionId === sessionId,
  );
}

function hasKnownActiveStream(state: SessionRuntimeStateForSelectors): boolean {
  return (
    Object.keys(state.streamControllers ?? {}).length > 0 ||
    state.activeStreamSessionId != null
  );
}

export function selectIsSessionStreaming(
  state: SessionRuntimeStateForSelectors,
  sessionId?: string | null,
): boolean {
  const sid = resolveSid(state, sessionId);
  if (!sid) return Boolean(state.isStreaming);
  // 兼容未记录 controller/active 的旧状态/测试夹具：回退全局字段
  if (!hasKnownActiveStream(state)) return Boolean(state.isStreaming);
  if (state.pausedStreams?.[sid]) return false;
  if (hasOwn(state.streamControllers, sid)) {
    return Boolean(state.streamControllers?.[sid]);
  }
  return state.activeStreamSessionId === sid && Boolean(state.isStreaming);
}

export function selectIsSessionSending(
  state: SessionRuntimeStateForSelectors,
  sessionId?: string | null,
): boolean {
  const sid = resolveSid(state, sessionId);
  if (!sid) return Boolean(state.isSending);
  if (!hasKnownActiveStream(state)) return Boolean(state.isSending);
  if (hasOwn(state.streamControllers, sid)) {
    return Boolean(state.isSending);
  }
  return state.activeStreamSessionId === sid && Boolean(state.isSending);
}
