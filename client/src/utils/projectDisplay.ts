/**
 * 项目展示层清洗（只影响 UI，不回写后端）。
 *
 * 背景：自动创建项目名来自 LLM 摘要，可能夹带 `<snip-boundary>` / `<system-info>`
 * 这类标记；列表截断后尤其难辨认。P2-3 在展示前做轻量清洗。
 */

/** 去掉标签片段并归一化空白（清洗后可能为空，调用方用 `|| 未命名项目` 兜底） */
export function sanitizeProjectDisplayName(name: string): string {
  const cleaned = name
    .replace(/<\/?[^>\n]{1,60}>/g, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/\*\*|__/g, " ")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[ \t]+/g, " ")
    .trim();
  // 连续重复短句压缩（如「请继续 请继续 请继续」⇒「请继续」）
  const parts = cleaned.split(/\s+/).filter(Boolean);
  return parts.filter((part, i) => part !== parts[i - 1]).join(" ");
}

/** 将轻量 Markdown 转为纯文本（保留换行），用于讨论记录摘要等小字号展示 */
export function stripMarkdownToPlainText(text: string): string {
  const plain = text
    .replace(/<\/?[^>\n]{1,60}>/g, " ")
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/\*\*|__/g, " ")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/[ \t]+/g, " ");
  return plain
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}
