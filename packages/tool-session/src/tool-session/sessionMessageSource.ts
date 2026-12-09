/**
 * 工具侧读取会话消息的唯一入口（2026-10-23；2026-12-09 迁入 tool-session）
 *
 * 背景：`BriefTool` / `SaveConversationTool` 此前直接调用旧服务
 * `chatService.getSessionMessages`（`@modules/chat` 的 `ChatServiceImpl`）。
 * 该服务读的是历史目录 `chat_sessions/*.json`，**没有任何写入方**，也不带归属信息
 * ⇒ 工具拿到的永远是空数组，且是一条绕过身份分区的旁路。
 *
 * 现在统一改走 `CoreAPI.getSessionMessages`（事件派生 + 身份作用域存储）。
 *
 * 2026-12-09（工具层拆包扫尾 P3）：工具迁入 `packages/tool-session` 后，
 * 包内不得再动态 import `app/src/runtime/api/CoreAPIImpl` ⇒ 改为**端口注入**：
 * app 在启动期调用 {@link setSessionMessagesReader} 注入 CoreAPI 读取实现；
 * 未注入时 **fail-closed 抛错**（不得静默返回空数组，否则与「无消息」不可区分）。
 */
import type { SessionMessage } from '@openliri/service/session';

/** CoreAPI 返回的消息形状（见 `SessionMessagesRead.getSessionMessages`） */
export interface CoreSessionMessage {
  id: string;
  role: string;
  content: string;
  timestamp: number;
}

/** 读取端口（app 注入 CoreAPI；测试可直接传入） */
export type SessionMessagesReader = (
  sessionId: string
) => Promise<{ messages: CoreSessionMessage[] }>;

let defaultReader: SessionMessagesReader | null = null;

/** app 启动期注入会话消息读取端口（传 `null` 卸载） */
export function setSessionMessagesReader(
  reader: SessionMessagesReader | null
): void {
  defaultReader = reader;
}

/**
 * 把 CoreAPI 消息映射为 `SessionMessage` 形状（`createdAt` 由 `timestamp` 还原）。
 *
 * 纯函数，便于单独验证边界（`content` 非字符串 / 空集合）。
 */
export function toSessionMessages(
  messages: CoreSessionMessage[]
): SessionMessage[] {
  return messages.map(
    (message) =>
      ({
        id: message.id,
        type: message.role,
        content:
          typeof message.content === 'string'
            ? message.content
            : JSON.stringify(message.content),
        createdAt: new Date(message.timestamp),
      }) as unknown as SessionMessage
  );
}

/**
 * 读取指定会话的消息（按当前请求身份过滤；无权限 / 不存在 ⇒ 空数组）。
 *
 * @param sessionId 会话 ID
 * @param reader 可选的读取端口（缺省使用启动期注入的 reader）
 * @returns 会话消息（`SessionMessage` 形状）
 * @throws 未注入 reader 且未显式传入 ⇒ 明确失败（fail-closed）
 */
export async function loadSessionMessages(
  sessionId: string,
  reader?: SessionMessagesReader
): Promise<SessionMessage[]> {
  const read = reader ?? defaultReader;
  if (!read) {
    throw new Error(
      'SessionMessagesReader 未注入：请在启动期调用 setSessionMessagesReader（或显式传入 reader）'
    );
  }
  const { messages } = await read(sessionId);
  return toSessionMessages(messages);
}
