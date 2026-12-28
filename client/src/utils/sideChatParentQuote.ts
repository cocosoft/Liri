import { formatSessionSelectionQuote } from "./sessionQuote";

/** 2026-12-27 Issue #75：引用到主对话时单条回复最多保留的字符数 */
export const MAX_SIDE_CHAT_PARENT_QUOTE_CHARS = 6000;

export function buildSideChatParentQuote(
  content: string,
  maxChars: number = MAX_SIDE_CHAT_PARENT_QUOTE_CHARS
): string {
  const trimmed = content.trim();
  if (!trimmed) return "";
  const limit =
    Number.isInteger(maxChars) && maxChars > 0
      ? maxChars
      : MAX_SIDE_CHAT_PARENT_QUOTE_CHARS;
  const clipped =
    trimmed.length > limit ? `${trimmed.slice(0, limit)}\n…` : trimmed;
  return formatSessionSelectionQuote(clipped);
}
