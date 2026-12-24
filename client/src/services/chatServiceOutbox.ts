import { handleClientError } from "../utils/handleError";
import { createLogger } from "../utils/logger";
import i18n from "@/i18n";

const logger = createLogger("chatService");
const CHAT_OUTBOX_KEY = "liri-chat-outbox-v1";

export interface ChatOutboxEntry {
  id: string;
  sessionId: string;
  message: {
    id: string;
    role: string;
    content: string;
    timestamp: number;
    session_id: string;
    replyToId?: string;
  };
  queuedAt: number;
}

export function readOutbox(): ChatOutboxEntry[] {
  try {
    const raw = localStorage.getItem(CHAT_OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ChatOutboxEntry[]) : [];
  } catch (e) {
    handleClientError(e, { module: "services:chat", action: "readOutbox" });
    return [];
  }
}

export function writeOutbox(entries: ChatOutboxEntry[]): void {
  try {
    if (entries.length === 0) {
      localStorage.removeItem(CHAT_OUTBOX_KEY);
    } else {
      localStorage.setItem(CHAT_OUTBOX_KEY, JSON.stringify(entries));
    }
  } catch (e) {
    handleClientError(e, { module: "services:chat", action: "writeOutbox" });
  }
}

/**
 * 构建"连接已断开且无可用检查点"的报错文案（§13.9 报错语义拆分）
 *
 * @param messagePersisted 用户消息是否已落盘（前端写前落盘成功 → 后端已持久化；
 *   失败 → 已入 outbox 待网络恢复后自动补发）
 * @param progressInfo 断线前已生成的内容统计（无内容时为"尚未产生内容"）
 */
export function buildStreamFailureMessage(
  messagePersisted: boolean,
  progressInfo: string,
): string {
  const actionHint = messagePersisted
    ? i18n.t("chat.error.actionRepersisted")
    : i18n.t("chat.error.actionOutboxed");
  return i18n.t("chat.error.disconnectNoCheckpoint", {
    progress: progressInfo,
    actionHint,
  });
}

/** 断网时暂存待补发的用户消息（幂等：同 id 不重复入队） */
export function enqueueOutbox(
  message: ChatOutboxEntry["message"],
  sessionId: string,
): void {
  const entries = readOutbox();
  if (entries.some((en) => en.id === message.id)) return;
  entries.push({ id: message.id, sessionId, message, queuedAt: Date.now() });
  writeOutbox(entries);
  logger.info("用户消息进入 outbox，待网络恢复后补发", {
    messageId: message.id,
    sessionId,
  });
}

/** 发送成功后清除该会话待补发消息（后端已持久化该轮用户消息，避免重复） */
export function clearOutboxForSession(sessionId: string): void {
  const entries = readOutbox().filter((en) => en.sessionId !== sessionId);
  writeOutbox(entries);
}
