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
 * 零依赖 HTML → Markdown（唯一实现，2026-12-18 T-02 / 2026-12-21 Phase 2 归一）
 *
 * 使用方：
 * - `DocxExtractor`（mammoth HTML → Markdown）；
 * - `tool-office` 的 HtmlConverter / RssConverter / OutlookMsgConverter（原 cheerio 实现已删除）。
 *
 * 不引入 cheerio，保持 infra 零新依赖；未识别标签按「透明容器」递归渲染子节点。
 */

interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: HtmlChild[];
}

type HtmlChild = HtmlNode | string;

/** 与旧 MarkdownifyOptions 同名同义（默认值一致） */
export interface HtmlMarkdownOptions {
  headingStyle?: 'atx' | 'setext';
  bulletListMarker?: string;
  codeBlockStyle?: 'fenced' | 'indented';
  emDelimiter?: string;
  strongDelimiter?: string;
  linkStyle?: 'inlined' | 'referenced';
}

interface HtmlMarkdownConfig extends Required<HtmlMarkdownOptions> {
  refs: string[];
}

const DEFAULT_OPTIONS: Required<HtmlMarkdownOptions> = {
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
  strongDelimiter: '**',
  linkStyle: 'inlined',
};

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

/** 与旧 HtmlMarkdownify 一致的整块丢弃标签（正文/导航噪声） */
const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'nav',
  'footer',
  'header',
  'aside',
  'iframe',
]);

const SKIP_CLASS_TOKENS = new Set(['sidebar', 'nav', 'menu']);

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
  const re =
    /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function appendText(
  parent: HtmlNode,
  raw: string,
  preserveWhitespace = false
): void {
  const decoded = decodeHtmlEntities(raw);
  const text = preserveWhitespace ? decoded : decoded.replace(/\s+/g, ' ');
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
      const preserve = stack.some((node) => node.tag === 'pre');
      appendText(
        stack[stack.length - 1],
        html.slice(lastIndex, match.index),
        preserve
      );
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
    const preserve = stack.some((node) => node.tag === 'pre');
    appendText(stack[stack.length - 1], html.slice(lastIndex), preserve);
  }
  return root;
}

function rawText(node: HtmlNode): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : rawText(child)))
    .join('');
}

function renderChildren(node: HtmlNode, cfg: HtmlMarkdownConfig): string {
  return node.children
    .map((child) =>
      typeof child === 'string' ? child : renderNode(child, cfg)
    )
    .join('');
}

function escapeUri(uri: string): string {
  return uri.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
}

function skipNode(node: HtmlNode): boolean {
  if (SKIP_TAGS.has(node.tag)) return true;
  const cls = (node.attrs.class ?? '').toLowerCase().split(/\s+/);
  return cls.some((token) => SKIP_CLASS_TOKENS.has(token));
}

function renderNode(node: HtmlNode, cfg: HtmlMarkdownConfig): string {
  if (skipNode(node)) return '';
  const tag = node.tag;

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = renderChildren(node, cfg).trim();
    if (!text) return '';
    if (cfg.headingStyle === 'setext' && level <= 2) {
      const underline = (level === 1 ? '=' : '-').repeat(
        Math.max(3, text.length)
      );
      return `\n\n${text}\n${underline}\n\n`;
    }
    return `\n\n${'#'.repeat(level)} ${text}\n\n`;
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
      const content = renderChildren(node, cfg).trim();
      if (!content) return '';
      return tag === 'p' || tag === 'div'
        ? `\n\n${content}\n\n`
        : `${content}\n`;
    }
    case 'strong':
    case 'b': {
      const content = renderChildren(node, cfg).trim();
      return content
        ? `${cfg.strongDelimiter}${content}${cfg.strongDelimiter}`
        : '';
    }
    case 'em':
    case 'i': {
      const content = renderChildren(node, cfg).trim();
      return content ? `${cfg.emDelimiter}${content}${cfg.emDelimiter}` : '';
    }
    case 'a': {
      const href = (node.attrs.href ?? '').trim();
      const text = renderChildren(node, cfg).trim() || href;
      if (!href || href.startsWith('javascript:')) return text;
      if (href === text) return href;
      if (cfg.linkStyle === 'referenced') {
        const id = cfg.refs.length + 1;
        cfg.refs.push(`[${id}]: ${escapeUri(href)}`);
        return `[${text}][${id}]`;
      }
      return `[${text}](${escapeUri(href)})`;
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
      return `![${alt}](${escapeUri(src)})`;
    }
    case 'code': {
      const text = rawText(node);
      return text.trim() ? `\`${text}\`` : '';
    }
    case 'pre': {
      const codeNode = node.children.find(
        (child): child is HtmlNode =>
          typeof child !== 'string' && child.tag === 'code'
      );
      const raw = rawText(node).replace(/^\n+|\n+$/g, '');
      if (cfg.codeBlockStyle === 'indented') {
        const indented = raw
          .split('\n')
          .map((line) => `    ${line}`)
          .join('\n');
        return `\n\n${indented}\n\n`;
      }
      const lang =
        (codeNode?.attrs.class ?? '').match(/language-([\w+-]+)/)?.[1] ?? '';
      return `\n\`\`\`${lang}\n${raw}\n\`\`\`\n`;
    }
    case 'blockquote': {
      const content = renderChildren(node, cfg).trim();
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
        const prefix = ordered ? `${index}.` : cfg.bulletListMarker || '-';
        const content = renderChildren(child, cfg).trim().replace(/\n+/g, ' ');
        if (content) items.push(`${prefix} ${content}`);
      }
      return items.length ? `\n${items.join('\n')}\n` : '';
    }
    case 'li':
      return renderChildren(node, cfg);
    case 'input': {
      const type = (node.attrs.type ?? '').toLowerCase();
      if (type !== 'checkbox' && type !== 'radio') return '';
      return 'checked' in node.attrs ? '[x]' : '[ ]';
    }
    case 'dl': {
      const lines: string[] = [];
      for (const child of node.children) {
        if (typeof child === 'string') continue;
        if (child.tag === 'dt') {
          lines.push(`\n**${renderChildren(child, cfg).trim()}**`);
        } else if (child.tag === 'dd') {
          lines.push(`: ${renderChildren(child, cfg).trim()}`);
        }
      }
      return lines.length ? `${lines.join('\n')}\n` : '';
    }
    case 'figure':
      return `${renderChildren(node, cfg).trim()}\n`;
    case 'figcaption':
      return `*${renderChildren(node, cfg).trim()}*\n`;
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
                renderChildren(cell, cfg)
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
      return renderChildren(node, cfg);
  }
}

/** 把 HTML 转为 Markdown（压缩多余空行，去掉首尾空白） */
export function htmlToMarkdown(
  html: string,
  options?: HtmlMarkdownOptions
): string {
  const cfg: HtmlMarkdownConfig = {
    ...DEFAULT_OPTIONS,
    ...options,
    refs: [],
  };
  // 先剔除脚本/样式/无脚本块，避免其内容被当成正文解析
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '');
  const rendered = renderChildren(parseHtml(cleaned), cfg);
  const refsBlock = cfg.refs.length ? `\n\n${cfg.refs.join('\n')}` : '';
  return `${rendered}${refsBlock}`
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
