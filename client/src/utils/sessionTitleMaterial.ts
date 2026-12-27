export interface SessionTitleMessageLike {
  role?: string;
  content?: unknown;
}

export interface SessionTitleMaterial {
  userMessage: string;
  assistantResponse: string;
}

function plainText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (
        block &&
        typeof block === "object" &&
        "value" in block &&
        typeof (block as { value?: unknown }).value === "string"
      ) {
        return (block as { value: string }).value;
      }
      return "";
    })
    .join("")
    .trim();
}

/**
 * 2026-12-27 Issue #720（对标 DSH sessionTitle.refresh）：
 * 提取标题刷新素材：首条非空用户文本 + 最新非空助手文本。
 */
export interface ResolveTitleRefreshMaterialInput {
  sessionId: string;
  activeSessionId?: string | null;
  activeMessages: readonly SessionTitleMessageLike[];
  fetchMessages: (
    sessionId: string
  ) => Promise<readonly SessionTitleMessageLike[]>;
}

/**
 * 2026-12-27 Issue #748：查看非当前会话详情时按目标 sessionId 拉取消息，
 * 避免误用当前 chatStore 的消息生成错误标题素材。
 */
export async function resolveTitleRefreshMaterial(
  input: ResolveTitleRefreshMaterialInput
): Promise<SessionTitleMaterial> {
  const messages =
    input.activeSessionId === input.sessionId
      ? input.activeMessages
      : await input.fetchMessages(input.sessionId);
  return buildTitleRefreshMaterial(messages);
}

export function buildTitleRefreshMaterial(
  messages: readonly SessionTitleMessageLike[]
): SessionTitleMaterial {
  let userMessage = "";
  let assistantResponse = "";
  for (const message of messages) {
    if (message.role === "user" && !userMessage) {
      const text = plainText(message.content);
      if (text) userMessage = text;
    }
    if (message.role === "assistant") {
      const text = plainText(message.content);
      if (text) assistantResponse = text;
    }
  }
  return { userMessage, assistantResponse };
}
