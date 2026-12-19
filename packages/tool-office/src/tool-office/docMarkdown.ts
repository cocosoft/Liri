/**
 * 简易 Markdown 结构解析（doc_generate 原生生成器 / officecli 命令构造共用）。
 *
 * 只覆盖办公文档生成用到的子集：标题、段落、无序/有序列表、GFM 表格、独立图片行、分隔线。
 */

export interface MarkdownImage {
  alt: string;
  src: string;
}

export type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; rows: string[][] }
  | { type: 'image'; image: MarkdownImage }
  | { type: 'hr' };

export interface SheetRow {
  cells: string[];
  bold: boolean;
}

export interface MarkdownSlide {
  title: string;
  lines: string[];
  tables: string[][][];
  images: MarkdownImage[];
}

/** 去掉常见行内 Markdown 标记（xlsx 等无富文本单元格场景）。 */
export function stripMarkdownInline(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1');
}

/** xlsx 数值字面量判定（officecli/native 共用，避免重复定义同名常量） */
export const XLSX_NUMERIC_RE = /^-?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$/;

export const MARKDOWN_IMAGE_LINE_RE =
  /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)\s*$/;
const INLINE_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/g;
const TABLE_SEPARATOR_CELL_RE = /^:?-{1,}:?$/;

/** 拆分表格行：保留首尾及中间空单元格，支持 `\|` 转义。 */
export function splitTableRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && text[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** 是否为 Markdown 表格分隔行（|---|:---:|---|）。 */
export function isTableSeparatorRow(cells: readonly string[]): boolean {
  return (
    cells.length > 0 &&
    cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell.trim()))
  );
}

function isTableLine(trimmed: string): boolean {
  return trimmed.startsWith('|') || trimmed.includes('|');
}

/** 解析 Markdown 为块列表（供原生 docx/pptx 等使用）。 */
export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) {
      index++;
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      index++;
      continue;
    }

    const imageMatch = trimmed.match(MARKDOWN_IMAGE_LINE_RE);
    if (imageMatch) {
      blocks.push({
        type: 'image',
        image: { alt: imageMatch[1] ?? '', src: imageMatch[2]! },
      });
      index++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: Math.min(3, headingMatch[1]!.length),
        text: headingMatch[2]!.trim(),
      });
      index++;
      continue;
    }

    if (isTableLine(trimmed)) {
      const tableLines: string[] = [];
      while (index < lines.length) {
        const next = lines[index]!.trim();
        if (!next || !isTableLine(next)) break;
        tableLines.push(next);
        index++;
      }
      const rows = tableLines
        .map(splitTableRow)
        .filter((cells) => !isTableSeparatorRow(cells));
      if (rows.length > 0) {
        blocks.push({ type: 'table', rows });
      }
      continue;
    }

    if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed);
      const items: string[] = [];
      while (index < lines.length) {
        const current = lines[index]!.trim();
        const match = current.match(/^(?:[-*+]|\d+\.)\s+(.*)$/);
        if (!match) break;
        items.push(match[1]!.trim());
        index++;
      }
      if (items.length > 0) blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // 普通段落：连续非空、非特殊行合并（保留换行）
    const paragraphLines: string[] = [trimmed];
    index++;
    while (index < lines.length) {
      const next = lines[index]!.trim();
      if (
        !next ||
        /^-{3,}$/.test(next) ||
        MARKDOWN_IMAGE_LINE_RE.test(next) ||
        /^#{1,6}\s+/.test(next) ||
        isTableLine(next) ||
        /^(?:[-*+]|\d+\.)\s+/.test(next)
      ) {
        break;
      }
      paragraphLines.push(next);
      index++;
    }
    blocks.push({ type: 'paragraph', text: paragraphLines.join('\n') });
  }

  return blocks;
}

/**
 * Markdown → 工作表行（用于原生/officecli xlsx）。
 * 表格保留空单元格且跳过 `|---|` 分隔行；非表格行转为单列单元格（标题行加粗）。
 */
export function parseSheetRows(content: string): SheetRow[] {
  const lines = content.split(/\r?\n/);
  const rows: SheetRow[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!.trim();
    if (!line || /^-{3,}$/.test(line) || MARKDOWN_IMAGE_LINE_RE.test(line)) {
      index++;
      continue;
    }

    if (isTableLine(line)) {
      const tableLines: string[] = [];
      while (index < lines.length) {
        const next = lines[index]!.trim();
        if (!next || !isTableLine(next)) break;
        tableLines.push(next);
        index++;
      }
      let firstDataRow = true;
      for (const tableLine of tableLines) {
        const cells = splitTableRow(tableLine);
        if (isTableSeparatorRow(cells)) continue;
        if (cells.length === 1 && cells[0] === '') continue;
        rows.push({
          cells: cells.map((cell) => stripMarkdownInline(cell)),
          bold: firstDataRow,
        });
        firstDataRow = false;
      }
      continue;
    }

    let text = line;
    let bold = false;
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      text = stripMarkdownInline(heading[1]!.trim());
      bold = true;
    } else if (/^[-*+]\s+/.test(line)) {
      text = `• ${stripMarkdownInline(line.replace(/^[-*+]\s+/, ''))}`;
    } else if (/^\d+\.\s+/.test(line)) {
      text = stripMarkdownInline(line);
    } else {
      text = stripMarkdownInline(line);
    }
    rows.push({ cells: [text], bold });
    index++;
  }

  return rows;
}

/** Markdown → 幻灯片结构（`---` 分页，`#` 为页标题，其余为正文/表格/图片）。 */
export function parsePptxSlides(content: string): MarkdownSlide[] {
  const lines = content.split(/\r?\n/);
  const slides: MarkdownSlide[] = [];
  let current: MarkdownSlide = {
    title: '',
    lines: [],
    tables: [],
    images: [],
  };
  let hasContent = false;

  const flush = (): void => {
    if (hasContent) slides.push(current);
    current = { title: '', lines: [], tables: [], images: [] };
    hasContent = false;
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!.trim();
    if (/^-{3,}$/.test(line)) {
      flush();
      index++;
      continue;
    }
    if (!line) {
      index++;
      continue;
    }
    hasContent = true;

    const imageMatch = line.match(MARKDOWN_IMAGE_LINE_RE);
    if (imageMatch) {
      current.images.push({
        alt: imageMatch[1] ?? '',
        src: imageMatch[2]!,
      });
      index++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const text = heading[2]!.trim();
      if (heading[1]!.length === 1 && !current.title) {
        current.title = text;
      } else if (text) {
        current.lines.push(text);
      }
      index++;
      continue;
    }

    if (isTableLine(line)) {
      const tableLines: string[] = [];
      while (index < lines.length) {
        const next = lines[index]!.trim();
        if (!next || !isTableLine(next)) break;
        tableLines.push(next);
        index++;
      }
      const rows = tableLines
        .map(splitTableRow)
        .filter((cells) => !isTableSeparatorRow(cells));
      if (rows.length > 0) current.tables.push(rows);
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      current.lines.push(`• ${line.replace(/^[-*+]\s+/, '')}`);
    } else {
      current.lines.push(line);
    }
    index++;
  }
  flush();

  if (slides.length === 0) {
    slides.push({ title: '演示文稿', lines: [], tables: [], images: [] });
  }
  return slides;
}

export type DocxSegment =
  | { type: 'text'; text: string }
  | { type: 'image'; image: MarkdownImage };

/**
 * 按图片拆分 Markdown（docx 的 officecli 路径先写文本段，再逐张插图，保持图片嵌入与顺序）。
 */
export function splitDocxImageSegments(content: string): DocxSegment[] {
  const segments: DocxSegment[] = [];
  let lastIndex = 0;
  INLINE_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_IMAGE_RE.exec(content)) !== null) {
    const before = content.slice(lastIndex, match.index);
    if (before.trim()) segments.push({ type: 'text', text: before });
    segments.push({
      type: 'image',
      image: { alt: match[1] ?? '', src: match[2]! },
    });
    lastIndex = match.index + match[0].length;
  }

  const tail = content.slice(lastIndex);
  if (tail.trim()) segments.push({ type: 'text', text: tail });
  if (segments.length === 0 && content.trim()) {
    segments.push({ type: 'text', text: content });
  }
  return segments;
}

/** CSV-ish 单元格转义（officecli table `data`：分号分行、逗号分列、双引号转义）。 */
export function escapeOfficeCsvCell(value: string): string {
  const text = value.replace(/\r?\n/g, ' ');
  return /[",;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 表格行 → officecli table `data` 属性字符串。 */
export function toOfficeTableData(
  rows: readonly (readonly string[])[]
): string {
  return rows
    .map((row) => row.map((cell) => escapeOfficeCsvCell(cell)).join(','))
    .join(';');
}
