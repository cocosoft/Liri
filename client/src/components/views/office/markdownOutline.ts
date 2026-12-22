/**
 * Markdown 标题大纲解析（供办公预览侧边大纲使用）
 *
 * 识别 ATX 标题（# ~ ######），跳过围栏代码块（``` / ~~~）内的行，
 * 去除行内 Markdown 标记后作为显示文本。index 为标题在正文中的出现序号，
 * 与渲染后的 h1–h6 DOM 顺序一一对应。
 */

export interface MarkdownHeading {
  /** 标题在文档中的顺序号，与渲染后 h1–h6 的 DOM 顺序对应 */
  index: number;
  level: number;
  text: string;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .trim();
}

/**
 * 根据当前滚动位置选出激活标题序号：
 * 取 top <= viewportTop + offset 的最后一个标题（视口顶部最近滚过的标题）；
 * 全部在下方时回退第一个标题；无标题返回 null。
 */
export function pickActiveMarkdownHeading(
  tops: readonly number[],
  viewportTop: number,
  offset = 64,
): number | null {
  if (tops.length === 0) return null;
  const threshold = viewportTop + offset;
  let active = 0;
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index]! <= threshold) active = index;
  }
  return active;
}

export function parseMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  let fence: string | null = null;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) {
        fence = marker;
      } else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        /^[`~]+$/.test(line)
      ) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const text = stripInlineMarkdown(match[2]!);
    if (!text) continue;
    headings.push({
      index: headings.length,
      level: match[1]!.length,
      text,
    });
  }
  return headings;
}
