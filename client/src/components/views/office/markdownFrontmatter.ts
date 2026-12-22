/**
 * Markdown 前置 YAML frontmatter 解析（办公文件预览用）。
 * 仅解析 `---` 开头且由 `---`/`...` 闭合的首部块；不引入 YAML 依赖。
 * - 合法 key/value（含引号、块标量 `|`/`>`、`- ` 列表）⇒ 字段列表 + 去除块后的正文
 * - 非法行/空块/未闭合块按约定降级（非法展示原文、空块不展示、未闭合视为正文）
 */

export interface FrontmatterField {
  key: string;
  value: string;
}

export interface ParsedMarkdownFrontmatter {
  /** 解析成功且非空的字段列表；null 表示无 frontmatter 或非法 */
  fields: FrontmatterField[] | null;
  /** 非法 frontmatter 的原始块（用于原样展示） */
  raw: string | null;
  /** 去除 frontmatter 后的正文（未闭合/无 frontmatter 时等于原文） */
  body: string;
}

function unquote(value: string): string {
  const v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    return v.slice(1, -1);
  }
  return v;
}

function parseBlock(block: string): FrontmatterField[] | null {
  const lines = block.split("\n");
  const fields: FrontmatterField[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    if (/^\s/.test(line)) {
      // 无归属的缩进行 ⇒ 非法
      return null;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) return null;
    const key = line.slice(0, idx).trim();
    if (!key) return null;
    let value = line.slice(idx + 1).trim();
    i++;

    if (value === "" || value === "|" || value === ">") {
      // 收集后续缩进行 / 列表项
      const collected: string[] = [];
      const rawCollected: string[] = [];
      while (i < lines.length && (/^\s/.test(lines[i]!) || lines[i]!.trim() === "")) {
        const cont = lines[i]!;
        i++;
        if (!cont.trim()) continue;
        const trimmed = cont.trim();
        rawCollected.push(trimmed);
        if (trimmed.startsWith("- ")) {
          collected.push(trimmed.slice(2).trim());
        } else {
          collected.push(trimmed);
        }
      }
      if (value === "") {
        // 列表 / 嵌套映射保留 authored YAML 多行形态（对齐 dsh frontmatter 展示）
        value = rawCollected.join("\n");
      } else if (value === "|") {
        value = collected.join("\n");
      } else {
        value = collected.join(" ");
      }
    } else {
      value = unquote(value);
    }
    if (value !== "") {
      fields.push({ key, value });
    }
  }
  return fields.length > 0 ? fields : null;
}

export function parseMarkdownFrontmatter(
  content: string,
): ParsedMarkdownFrontmatter {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { fields: null, raw: null, body: content };
  }
  const rest = normalized.slice(4);
  const endMatch = /^(?:---|\.\.\.)(?:\n|$)|\n(?:---|\.\.\.)(?:\n|$)/.exec(rest);
  if (!endMatch) {
    return { fields: null, raw: null, body: content };
  }
  const block = rest.slice(0, endMatch.index);
  const body = rest.slice(endMatch.index + endMatch[0].length);
  if (!block.trim()) {
    return { fields: null, raw: null, body };
  }
  const fields = parseBlock(block);
  if (!fields) {
    return { fields: null, raw: block, body };
  }
  return { fields, raw: null, body };
}
