/**
 * 办公 AI 面板专用 chat 会话的复用与持久化。
 * 目的：避免每次进入 /office 后首次发送消息都新建一条「办公文档」会话。
 */

/** localStorage 持久化键 */
export const OFFICE_CHAT_SESSION_KEY = "liri-office-chat-session-id";

/** 读取持久化的办公会话 id */
export function loadStoredOfficeChatSessionId(): string | null {
  try {
    return localStorage.getItem(OFFICE_CHAT_SESSION_KEY);
  } catch {
    // @ignore-catch — localStorage 不可用时视为无存储，走新建会话
    return null;
  }
}

/** 持久化办公会话 id */
export function saveStoredOfficeChatSessionId(sessionId: string): void {
  try {
    localStorage.setItem(OFFICE_CHAT_SESSION_KEY, sessionId);
  } catch {
    // @ignore-catch — localStorage 写入失败（配额/隐私模式）不影响本次会话使用
  }
}

/**
 * 选出可复用的办公会话 id：
 * 1. 本次挂载已记录的 current 仍存在 ⇒ 复用；
 * 2. 否则取持久化记录的 stored，仍存在 ⇒ 复用；
 * 3. 都不存在（首次使用或会话已删除）⇒ 返回 null，由调用方新建。
 */
export function pickReusableOfficeChatSessionId(
  current: string | null,
  stored: string | null,
  hasSession: (id: string) => boolean,
): string | null {
  if (current && hasSession(current)) return current;
  if (stored && hasSession(stored)) return stored;
  return null;
}
