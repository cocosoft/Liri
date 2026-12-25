/** 2026-12-25（对标 DSH message-quotes）：文本选段引用格式化 */
export function formatSessionSelectionQuote(selectedText: string): string {
  const normalized = selectedText.replace(/\r\n?/g, "\n");
  const trimmed = normalized.replace(/^\n+|\n+$/g, "");
  if (trimmed.trim().length === 0) return "";
  const quoted = trimmed
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  return `${quoted}\n\n`;
}
