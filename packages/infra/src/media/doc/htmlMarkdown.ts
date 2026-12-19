// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 零依赖 HTML → Markdown（2026-12-18，T-02 / 方案 §8 D-1）
 *
 * 用途：`DocxExtractor` 用 mammoth 产出的 HTML 还原 Markdown（标题 / 段落 / 表格 / 列表），
 * 让 `file_read(.docx)` 保持与旧 `DocxConverter` 同级的可读性，同时把实现收口到 infra
 * （infra 不引入 cheerio 等新依赖）。
 *
 * 只覆盖 mammoth / SheetJS 会产出的常见标签；未识别标签按「透明容器」递归渲染子节点。
 */

interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: HtmlChild[];
}

type HtmlChild = HtmlNode | string;

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 解码 HTML 实体（命名 + 十进制/十六进制数字引用） */
export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (match, code: string) => {
      if (code.startsWith('#')) {
        const value =
          code[1] === 'x' || code[1] === 'X'
            ? Number.parseInt(code.slice(2), 16)
            : Number.parseInt(code.slice(1), 10);
        return Number.isFinite(value) ? String.fromCodePoint(value) : match;
      }
      return NAMED_ENTITIES[code.toLowerCase()] ?? match;
    }
  );
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function appendText(parent: HtmlNode, raw: string): void {
  const text = decodeHtmlEntities(raw).replace(/\s+/g, ' ');
  if (text) parent.children.push(text);
}

function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: '#root', attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  const tagRe =
    /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^"'>])*?)(\/?)>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[\s\S]*?\?>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(html)) !== null) {
    if (match.index > lastIndex) {
      appendText(stack[stack.length - 1], html.slice(lastIndex, match.index));
    }
    lastIndex = tagRe.lastIndex;

    const tagName = match[2];
    if (!tagName) continue;
    const tag = tagName.toLowerCase();
    const closing = match[1] === '/';

    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const node: HtmlNode = {
      tag,
      attrs: parseAttrs(match[3] ?? ''),
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (match[4] !== '/' && !VOID_TAGS.has(tag)) stack.push(node);
  }

  if (lastIndex < html.length) {
    appendText(stack[stack.length - 1], html.slice(lastIndex));
  }
  return root;
}

function renderChildren(node: HtmlNode): string {
  return node.children
    .map((child) =>
      typeof child === 'string' ? child : renderNode(child)
    )
    .join('');
}

function renderNode(node: HtmlNode): string {
  const tag = node.tag;

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = renderChildren(node).trim();
    return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
  }

  switch (tag) {
    case 'br':
      return '\n';
    case 'hr':
      return '\n\n---\n\n';
    case 'p':
    case 'div':
    case 'section':
    case 'article':
    case 'header':
    case 'footer':
    case 'main':
    case 'body':
    case 'html':
    case '#root': {
      const content = renderChildren(node).trim();
      if (!content) return '';
      return tag === 'p' || tag === 'div' ? `\n\n${content}\n\n` : `${content}\n`;
    }
    case 'strong':
    case 'b': {
      const content = renderChildren(node).trim();
      return content ? `**${content}**` : '';
    }
    case 'em':
    case 'i': {
      const content = renderChildren(node).trim();
      return content ? `*${content}*` : '';
    }
    case 'a': {
      const href = (node.attrs.href ?? '').trim();
      const text = renderChildren(node).trim() || href;
      if (!href || href.startsWith('javascript:')) return text;
      return href === text ? href : `[${text}](${href})`;
    }
    case 'img': {
      const src = (node.attrs.src ?? '').trim();
      const alt = (node.attrs.alt ?? '').trim();
      if (!src) return '';
      if (src.startsWith('data:')) {
        // OFF-19：docx 内嵌图片在 mammoth HTML 中为 data URI；不内联 base64（避免撑爆上下文），
        // 但保留可读占位标记（alt 优先），不再整图静默丢弃。
        return alt ? `[图片: ${alt}]` : '[图片]';
      }
      return `![${alt}](${src})`;
    }
    case 'code': {
      const text = renderChildren(node);
      return text.trim() ? `\`${text}\`` : '';
    }
    case 'pre': {
      const text = renderChildren(node).replace(/^\n+|\n+$/g, '');
      return `\n\`\`\`\n${text}\n\`\`\`\n`;
    }
    case 'blockquote': {
      const content = renderChildren(node).trim();
      if (!content) return '';
      const quoted = content
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n');
      return `\n${quoted}\n`;
    }
    case 'ul':
    case 'ol': {
      const ordered = tag === 'ol';
      const items: string[] = [];
      let index = 0;
      for (const child of node.children) {
        if (typeof child === 'string') continue;
        if (child.tag !== 'li') continue;
        index++;
        const prefix = ordered ? `${index}.` : '-';
        const content = renderChildren(child).trim().replace(/\n+/g, ' ');
        if (content) items.push(`${prefix} ${content}`);
      }
      return items.length ? `\n${items.join('\n')}\n` : '';
    }
    case 'li':
      return renderChildren(node);
    case 'table': {
      const rows: string[][] = [];
      const collectRows = (current: HtmlNode): void => {
        for (const child of current.children) {
          if (typeof child === 'string') continue;
          if (child.tag === 'tr') {
            const cells: string[] = [];
            for (const cell of child.children) {
              if (typeof cell === 'string') continue;
              if (cell.tag !== 'th' && cell.tag !== 'td') continue;
              cells.push(
                renderChildren(cell)
                  .trim()
                  .replace(/\n+/g, ' ')
                  .replace(/\|/g, '\\|')
              );
            }
            if (cells.length > 0) rows.push(cells);
          } else if (
            child.tag === 'thead' ||
            child.tag === 'tbody' ||
            child.tag === 'tfoot'
          ) {
            collectRows(child);
          }
        }
      };
      collectRows(node);
      if (rows.length === 0) return '';
      const colCount = Math.max(...rows.map((row) => row.length));
      const pad = (row: string[]): string => {
        const cells = [...row];
        while (cells.length < colCount) cells.push('');
        return `| ${cells.join(' | ')} |`;
      };
      const header = pad(rows[0]);
      const separator = `| ${Array(colCount).fill('---').join(' | ')} |`;
      const body = rows.slice(1).map(pad).join('\n');
      return `\n\n${header}\n${separator}${body ? `\n${body}` : ''}\n\n`;
    }
    default:
      return renderChildren(node);
  }
}

/** 把 HTML 转为 Markdown（压缩多余空行，去掉首尾空白） */
export function htmlToMarkdown(html: string): string {
  const rendered = renderChildren(parseHtml(html));
  return rendered
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
