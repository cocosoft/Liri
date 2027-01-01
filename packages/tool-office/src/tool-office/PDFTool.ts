import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * PDFTool PDF 生成工具
 * 让 Agent 从文本内容生成 PDF 文档或提取 PDF 文字
 */
import { BaseTool } from '@openliri/tool-base';
import type {
  ToolParam,
  ToolResult,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract/Tool';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, extname, join, resolve } from 'path';
import { deflateSync } from 'zlib';

import { getLogger } from '@openliri/infra/monitoring';
import { sanitizeFileName as sanitizeFileNameBase } from '@openliri/service/services/file/fileNaming';
import { GLOBAL_OUTPUT_RECEIPT_NOTE } from './officeFileNaming';
import { readFileAsMarkdown } from './officeContentSource';
import { subsetTrueTypeFont } from './pdfFontSubset';
import {
  applyPdfOverlayAction,
  type PdfOverlayAction,
} from './pdfOverlayActions';
import {
  addPdfPageNumbersBuffer,
  addPdfWatermarkBuffer,
  cropPdfPagesBuffer,
  deletePdfPagesBuffer,
  duplicatePdfPagesBuffer,
  getPdfPageCount,
  insertBlankPagesBuffer,
  insertPdfPagesBuffer,
  mergePdfBuffers,
  PdfPageOperationError,
  reorderPdfPagesBuffer,
  rotatePdfPagesBuffer,
  slicePdfPagesBuffer,
  splitPdfPagesBuffer,
  updatePdfMetadataBuffer,
  type PdfMetadataPatch,
  type PdfPageNumberPosition,
} from '@openliri/infra/media/doc/pdfPageOperations';
import { parsePdfPageSelection } from '@openliri/infra/media/pdf/PdfPageSelection';
import {
  hasAdvancedMarkdown,
  latexToUnicode,
  mermaidToReadableLines,
  parseMarkdownBlocks,
  stripMarkdownInline,
} from './docMarkdown';
import { createWithOfficeCLI, isOfficeCLIAvailable } from './officeCliDocument';
import { PDF_OVERLAY_SCHEMA_PARAMS } from './pdfOverlaySchemaParams';
import {
  LANG_PROFILES,
  canUseStandardPdfFont,
  resolveLanguage,
  type LangKey,
} from '@openliri/infra/system/i18n/languageProfiles';
const logger = getLogger('tools:PDFTool:PDFTool');

/**
 * §8.7（2026-12-01）：统一失败出口。
 * 此前各出口只回 `{success:false,error}`，无 `failureKind` ⇒ 事件层空归因（历史 1 条）。
 */
function pdfFailure(
  message: string,
  failureKind: ToolFailureKind = 'tool_error'
): ToolResult {
  return { success: false, error: message, failureKind };
}

const PDF_ORGANIZE_ACTIONS = [
  'merge',
  'extract_pages',
  'rotate',
  'reorder',
  'delete_pages',
  'watermark',
  'page_numbers',
  'set_metadata',
  'duplicate_pages',
  'split',
  'crop',
  'insert_blank_page',
  'insert_pages',
  'text_overlay',
  'image_overlay',
  'fill_form',
  'stamp',
  'annotation',
  'update_overlay',
  'delete_overlay',
] as const;
type PdfOrganizeAction = (typeof PDF_ORGANIZE_ACTIONS)[number];

interface PDFInput {
  action: 'generate' | 'extract' | 'info' | PdfOrganizeAction;
  title?: string;
  content?: string;
  filename?: string;
  filepath?: string;
}

/**
 * WinAnsi（CP1252）0x80–0x9F 区段 Unicode → 字节映射（编码文本流用；
 * 可编码性判定由共享模块 canUseStandardPdfFont 负责）
 */
const WINANSI_MAP: Record<number, number> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};

/** PDF 生成字体输入：'standard' = 标准 14 字体（免嵌入，WinAnsi）；否则嵌入字体 */
type PdfFontInput = { filePath: string; fontName: string } | 'standard';

/**
 * 按语言解析 PDF 字体（方案 v4 §5.3 pdf）：
 * 1. 语言支持免嵌入 且 内容可被 WinAnsi 覆盖 → 标准 Helvetica；
 * 2. 否则按 LANG_PROFILES[lang].pdfFonts 候选探测存在性，返回 { filePath, fontName }（fontName 随所选文件）；
 * 3. 全部缺失 → null（调用方报错降级）。
 */
function resolvePdfFont(lang: LangKey, content: string): PdfFontInput | null {
  const profile = LANG_PROFILES[lang];
  if (!profile) return null;
  if (profile.pdfStandard && canUseStandardPdfFont(content)) return 'standard';
  for (const candidate of profile.pdfFonts ?? []) {
    try {
      if (existsSync(candidate.path)) {
        return { filePath: candidate.path, fontName: candidate.fontName };
      }
    } catch {
      /* 路径不可访问则尝试下一个 */
    }
  }
  return null;
}

/**
 * 为文档中出现的码点分配 CID（Identity-H 的 2 字节码位）。
 * 按码点升序从 1 起顺序编号（0 保留给 .notdef），CID 与实际字形经 CIDToGIDMap 关联；
 * 这样 ToUnicode 目标串可写入码点完整 UTF-16BE（非 BMP 为代理对），子集化后 CMap 也最小。
 */
function buildCidMap(chars: Set<string>): Map<number, number> {
  const cidMap = new Map<number, number>();
  const codePoints = Array.from(chars, (ch) => ch.codePointAt(0) ?? 0).sort(
    (a, b) => a - b
  );
  let cid = 1;
  for (const cp of codePoints) cidMap.set(cp, cid++);
  return cidMap;
}

/** 文本 → PDF 十六进制字符串（Identity-H：每个码点映射为一个 2 字节 CID） */
function toPdfHex(text: string, cidMap: ReadonlyMap<number, number>): string {
  let hex = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const cid = cidMap.get(cp) ?? cp;
    hex += cid.toString(16).padStart(4, '0');
  }
  return `<${hex}>`;
}

/** 文本 → WinAnsi 转义字符串（标准字体用，含 \ ( ) 转义与 CP1252 字节映射） */
function escapePdfString(text: string): string {
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x5c) {
      bytes.push(0x5c, 0x5c);
    } else if (code === 0x28) {
      bytes.push(0x5c, 0x28);
    } else if (code === 0x29) {
      bytes.push(0x5c, 0x29);
    } else if (code <= 0xff) {
      bytes.push(code);
    } else {
      bytes.push(WINANSI_MAP[code] ?? 0x3f);
    }
  }
  return Buffer.from(bytes).toString('latin1');
}

/**
 * 生成 ToUnicode CMap（保证 PDF 文本可复制/搜索）。
 * 目标串是该码点完整的 UTF-16BE 编码（非 BMP 为 4 字节代理对），
 * pdfjs 要求单个 CID 的目标串内自带完整代理对，否则会错拼成错误码点。
 */
function buildToUnicode(
  chars: Set<string>,
  cidMap: ReadonlyMap<number, number>
): string {
  const entries = Array.from(chars).map((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    const cid = (cidMap.get(cp) ?? cp).toString(16).padStart(4, '0');
    let utf16 = '';
    for (let i = 0; i < ch.length; i++) {
      utf16 += ch.charCodeAt(i).toString(16).padStart(4, '0');
    }
    return `<${cid}> <${utf16}>`;
  });
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${entries.length} beginbfchar
${entries.join('\n')}
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

/** 构建 PDF 文件（对象按序，xref 偏移精确计算） */
function buildPdf(objects: string[]): Buffer {
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj + '\n';
  }
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += 'xref\n';
  pdf += `0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  pdf += `startxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** 表格行在 PDF 中的网格排版（逐列已折行；2026-12-21 支持 Markdown 表格） */
interface PdfTableRowLayout {
  /** 各列折行后的文本（cells[col][line]） */
  cells: string[][];
  /** 各列宽度（pt） */
  colWidths: number[];
  /** 是否表头行（浅灰底） */
  isHeader: boolean;
  /** 整行高度（pt） */
  rowHeight: number;
}

/** Markdown 内容 → PDF 行（标题/列表/段落/表格行/代码/公式/流程图） */
interface PdfLine {
  text: string;
  isTitle: boolean;
  /** 存在时按网格绘制（text 仅用于字符收集/回退） */
  tableRow?: PdfTableRowLayout;
  /** 等宽代码行（左缩进 + 更小字号） */
  isCode?: boolean;
  /** 块级公式居中 */
  centered?: boolean;
  /** 覆盖默认字号（代码行等） */
  fontSize?: number;
}

function pdfLineHeight(line: PdfLine): number {
  if (line.tableRow) return line.tableRow.rowHeight;
  if (line.isTitle) return 28;
  if (line.isCode) return 15;
  return 18;
}

/** A4（595pt 宽）左右各留边距后可排版宽度（pt） */
const PDF_CONTENT_WIDTH_PT = 500;
const PDF_TITLE_FONT_SIZE = 20;
const PDF_HEADING_FONT_SIZE = 15;
const PDF_BODY_FONT_SIZE = 12;
const PDF_TITLE_LINE_HEIGHT = 24;

/** 判断字符是否按全角宽度计（CJK/全角/Emoji/扩展区） */
function isWidePdfChar(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

type PdfEncoding = 'winansi' | 'identity';

/**
 * 字号对应的最大单位数。
 * - standard/Helvetica：半角约 0.5em，按“半角单位”计（全角=2 单位）；
 * - identity/CID 字体：本生成器 `/DW 1000` 将所有字形按 1em 宽处理，每个码点一个 CID（1 单位）。
 */
function maxUnitsForFontSize(
  fontSize: number,
  encoding: PdfEncoding,
  widthPt = PDF_CONTENT_WIDTH_PT
): number {
  if (encoding === 'identity') {
    return Math.max(1, Math.floor(widthPt / fontSize));
  }
  return Math.max(1, Math.floor(widthPt / (fontSize * 0.5)));
}

/**
 * 按宽度折行（不截断、不丢字符）：默认全角按 2 单位、半角按 1 单位，
 * 保留原文所有字符（surrogate pair 不拆散）。`charUnits` 可供调用方按字体宽度模型覆盖。
 */
export function wrapTextForPdf(
  text: string,
  maxUnits: number,
  charUnits?: (ch: string) => number
): string[] {
  const lines: string[] = [];
  let current = '';
  let units = 0;

  for (const ch of text.replace(/\r/g, '')) {
    if (ch === '\n') {
      lines.push(current);
      current = '';
      units = 0;
      continue;
    }
    const width = charUnits
      ? charUnits(ch)
      : isWidePdfChar(ch.codePointAt(0) ?? 0)
        ? 2
        : 1;
    if (units + width > maxUnits && current.length > 0) {
      lines.push(current);
      current = '';
      units = 0;
    }
    current += ch;
    units += width;
  }
  if (current.length > 0 || lines.length === 0) lines.push(current);
  return lines;
}

/** Helvetica（PDF 标准 14 字体）ASCII 32..126 字宽表（1/1000 em） */
const HELVETICA_WIDTH_1000 = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278,
  278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584,
  584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556,
  833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278,
  278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500,
  500, 334, 260, 334, 584,
];

/**
 * 标准字体按 0.5em/单位折行；必须用 Helvetica 实际字宽（1 单位 = 500/1000 em）。
 * 若一律按半角 1 单位估算，大写字母等较宽字符会超出 500pt 页宽被裁切
 * （2026-12-20 CI en-US 实证：120 个 A 的长行回读少 12 个字符）；未知字符按 1em 保守折行。
 */
function helveticaCharUnits(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  const width =
    cp >= 32 && cp <= 126 ? HELVETICA_WIDTH_1000[cp - 32] : undefined;
  return typeof width === 'number' ? width / 500 : 2;
}

/** 按字体/编码模型的宽度折行 */
function wrapPdfText(
  text: string,
  fontSize: number,
  encoding: PdfEncoding,
  widthPt = PDF_CONTENT_WIDTH_PT
): string[] {
  const maxUnits = maxUnitsForFontSize(fontSize, encoding, widthPt);
  return encoding === 'identity'
    ? wrapTextForPdf(text, maxUnits, () => 1)
    : wrapTextForPdf(text, maxUnits, helveticaCharUnits);
}

const PDF_CODE_FONT_SIZE = 10;

/** Markdown 内容 → PDF 行（标题/列表/段落/表格/代码/公式/流程图） */
function markdownToPdfLines(content: string, encoding: PdfEncoding): PdfLine[] {
  const lines: PdfLine[] = [];
  const pushWrapped = (
    text: string,
    options: {
      isTitle?: boolean;
      isCode?: boolean;
      centered?: boolean;
      fontSize?: number;
    } = {}
  ): void => {
    const isTitle = options.isTitle ?? false;
    const fontSize =
      options.fontSize ??
      (isTitle ? PDF_HEADING_FONT_SIZE : PDF_BODY_FONT_SIZE);
    const widthPt = options.isCode
      ? PDF_CONTENT_WIDTH_PT - 12
      : PDF_CONTENT_WIDTH_PT;
    for (const wrapped of wrapPdfText(text, fontSize, encoding, widthPt)) {
      lines.push({
        text: wrapped,
        isTitle,
        ...(options.isCode ? { isCode: true } : {}),
        ...(options.centered ? { centered: true } : {}),
        ...(options.fontSize ? { fontSize: options.fontSize } : {}),
      });
    }
  };

  for (const block of parseMarkdownBlocks(content)) {
    if (block.type === 'heading') {
      pushWrapped(stripMarkdownInline(block.text), { isTitle: true });
    } else if (block.type === 'paragraph') {
      pushWrapped(stripMarkdownInline(block.text));
    } else if (block.type === 'list') {
      block.items.forEach((item, idx) => {
        const prefix = block.ordered ? `${idx + 1}. ` : '• ';
        pushWrapped(prefix + stripMarkdownInline(item));
      });
    } else if (block.type === 'table') {
      if (block.rows.length > 0) {
        lines.push(...buildPdfTableLines(block.rows, encoding));
      }
    } else if (block.type === 'image') {
      pushWrapped(`[图片：${block.image.alt || block.image.src}]`);
    } else if (block.type === 'hr') {
      pushWrapped('────────────────');
    } else if (block.type === 'code') {
      for (const codeLine of block.text.replace(/\r/g, '').split('\n')) {
        pushWrapped(codeLine || ' ', {
          isCode: true,
          fontSize: PDF_CODE_FONT_SIZE,
        });
      }
    } else if (block.type === 'math') {
      const readable = latexToUnicode(block.text) || block.text;
      pushWrapped(readable, { centered: true });
    } else if (block.type === 'mermaid') {
      const readable = mermaidToReadableLines(block.text);
      if (readable.length > 0) {
        for (const line of readable) pushWrapped(`• ${line}`);
      } else {
        pushWrapped('• 流程图');
      }
    }
  }
  return lines;
}

/** 文本在 PDF 中的排版宽度（pt，按编码/字体宽度模型） */
function measurePdfTextWidthPt(
  text: string,
  fontSize: number,
  encoding: PdfEncoding
): number {
  if (encoding === 'identity') {
    // 嵌入式 CID 字体 /DW 1000：每个码点 1em
    return Array.from(text).length * fontSize;
  }
  let units = 0;
  for (const ch of text) units += helveticaCharUnits(ch);
  return units * fontSize * 0.5;
}

/** 在指定列宽内折行（CJK 在两种编码下都按实际宽度单位计算，不越出单元格） */
function wrapPdfCellText(
  text: string,
  widthPt: number,
  fontSize: number,
  encoding: PdfEncoding
): string[] {
  const maxUnits =
    encoding === 'identity'
      ? Math.max(1, Math.floor(widthPt / fontSize))
      : Math.max(1, Math.floor(widthPt / (fontSize * 0.5)));
  return encoding === 'identity'
    ? wrapTextForPdf(text, maxUnits, () => 1)
    : wrapTextForPdf(text, maxUnits, helveticaCharUnits);
}

const PDF_TABLE_PADDING_X = 4;
const PDF_TABLE_LINE_HEIGHT = 15;
const PDF_TABLE_ROW_PADDING_Y = 6;

/** 将 GFM 表格行转为带网格布局的 PdfLine 序列（列宽统一、单元格折行、表头加底色） */
function buildPdfTableLines(
  rows: string[][],
  encoding: PdfEncoding
): PdfLine[] {
  const cleaned = rows.map((row) =>
    row.map((cell) => stripMarkdownInline(cell).trim())
  );
  const colCount = Math.max(1, ...cleaned.map((row) => row.length));
  const naturalWidths = Array.from({ length: colCount }, (_, col) => {
    const contentWidth = Math.max(
      ...cleaned.map((row) =>
        measurePdfTextWidthPt(row[col] ?? '', PDF_BODY_FONT_SIZE, encoding)
      )
    );
    return Math.ceil(contentWidth) + PDF_TABLE_PADDING_X * 2;
  });
  const totalNatural = naturalWidths.reduce((sum, w) => sum + w, 0);
  let colWidths = naturalWidths;
  if (totalNatural > PDF_CONTENT_WIDTH_PT) {
    const minColWidth = Math.min(
      24,
      Math.floor(PDF_CONTENT_WIDTH_PT / colCount)
    );
    const minTotal = minColWidth * colCount;
    const flexTotal = Math.max(1, totalNatural - minTotal);
    const flexBudget = Math.max(0, PDF_CONTENT_WIDTH_PT - minTotal);
    const scale = flexBudget / flexTotal;
    colWidths = naturalWidths.map((w) =>
      Math.max(minColWidth, Math.floor(minColWidth + (w - minColWidth) * scale))
    );
  }

  return cleaned.map((row, rowIndex) => {
    const wrappedCells = Array.from({ length: colCount }, (_, col) => {
      const text = row[col] ?? '';
      const widthPt = colWidths[col] ?? 24;
      return text
        ? wrapPdfCellText(
            text,
            Math.max(1, widthPt - PDF_TABLE_PADDING_X * 2),
            PDF_BODY_FONT_SIZE,
            encoding
          )
        : [''];
    });
    const maxLines = Math.max(1, ...wrappedCells.map((cell) => cell.length));
    return {
      text: row.join(' '),
      isTitle: false,
      tableRow: {
        cells: wrappedCells,
        colWidths,
        isHeader: rowIndex === 0,
        rowHeight: maxLines * PDF_TABLE_LINE_HEIGHT + PDF_TABLE_ROW_PADDING_Y,
      },
    };
  });
}

/** 按 A4 可用高度分页（正文 18pt 行高、标题 28pt 行高） */
function chunkPdfLines(
  lines: PdfLine[],
  title: string,
  encoding: PdfEncoding
): PdfLine[][] {
  const headerLineCount = wrapPdfText(
    title,
    PDF_TITLE_FONT_SIZE,
    encoding
  ).length;
  const capacityPts = Math.max(
    300,
    700 - Math.max(0, headerLineCount - 1) * PDF_TITLE_LINE_HEIGHT
  );
  const chunks: PdfLine[][] = [];
  let current: PdfLine[] = [];
  let used = 0;
  for (const line of lines) {
    const height = pdfLineHeight(line);
    if (used + height > capacityPts && current.length > 0) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(line);
    used += height;
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current);
  return chunks;
}

/** 单页内容流（页首标题 + 内容行/表格网格；winansi=标准字体，identity=嵌入字体） */
function pdfPageStream(
  title: string,
  pageLines: PdfLine[],
  encoding: PdfEncoding,
  cidMap: ReadonlyMap<number, number> = new Map()
): string {
  const show = (text: string): string =>
    encoding === 'winansi'
      ? `(${escapePdfString(text)}) Tj`
      : `${toPdfHex(text, cidMap)} Tj`;
  const ops: string[] = [];
  let cursorY = 790;
  const drawText = (text: string, x: number, y: number, size: number): void => {
    if (!text) return;
    ops.push('BT');
    ops.push(`/F1 ${size} Tf`);
    ops.push(`1 0 0 1 ${x} ${y} Tm`);
    ops.push(show(text));
    ops.push('ET');
  };
  const headerLines = wrapPdfText(title, PDF_TITLE_FONT_SIZE, encoding);
  drawText(headerLines[0] ?? '', 50, cursorY, PDF_TITLE_FONT_SIZE);
  for (let i = 1; i < headerLines.length; i++) {
    cursorY -= PDF_TITLE_LINE_HEIGHT;
    drawText(headerLines[i]!, 50, cursorY, PDF_TITLE_FONT_SIZE);
  }
  for (const line of pageLines) {
    if (line.tableRow) {
      const row = line.tableRow;
      const totalWidth = row.colWidths.reduce((sum, w) => sum + w, 0);
      const left = 50;
      const top = cursorY;
      const bottom = top - row.rowHeight;
      if (row.isHeader) {
        ops.push('0.93 g');
        ops.push(`${left} ${bottom} ${totalWidth} ${row.rowHeight} re f`);
        ops.push('0 g');
      }
      ops.push('0.55 G 0.5 w');
      ops.push(`${left} ${bottom} ${totalWidth} ${row.rowHeight} re S`);
      let dividerX = left;
      for (let col = 0; col < row.colWidths.length - 1; col++) {
        dividerX += row.colWidths[col] ?? 0;
        ops.push(`${dividerX} ${top} m ${dividerX} ${bottom} l S`);
      }
      let cellX = left;
      for (let col = 0; col < row.colWidths.length; col++) {
        const wrapped = row.cells[col] ?? [];
        for (let i = 0; i < wrapped.length; i++) {
          const baseline = top - 15 - i * PDF_TABLE_LINE_HEIGHT;
          drawText(
            wrapped[i]!,
            cellX + PDF_TABLE_PADDING_X,
            baseline,
            PDF_BODY_FONT_SIZE
          );
        }
        cellX += row.colWidths[col] ?? 0;
      }
      cursorY = bottom;
      continue;
    }
    const height = pdfLineHeight(line);
    cursorY -= height;
    const fontSize =
      line.fontSize ??
      (line.isTitle ? PDF_HEADING_FONT_SIZE : PDF_BODY_FONT_SIZE);
    const x = line.isCode
      ? 60
      : line.centered
        ? Math.max(
            50,
            50 +
              (PDF_CONTENT_WIDTH_PT -
                measurePdfTextWidthPt(line.text, fontSize, encoding)) /
                2
          )
        : 50;
    drawText(line.text, x, cursorY, fontSize);
  }
  return ops.join('\n');
}

/** 标准 14 字体（Helvetica / WinAnsi）PDF 构建：仅内容可被 WinAnsi 覆盖时使用（免嵌入） */
function buildStandardPdf(title: string, pageChunks: PdfLine[][]): Buffer {
  const pageCount = pageChunks.length;
  const objects: string[] = [];

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${Array.from(
      { length: pageCount },
      (_, i) => `${3 + i} 0 R`
    ).join(' ')}] /Count ${pageCount} >>\nendobj`
  );
  // 3..2+P: Page（Contents 从 3+P 起）
  for (let i = 0; i < pageCount; i++) {
    objects.push(
      `${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents ${3 + pageCount + i} 0 R >>\nendobj`
    );
  }
  pageChunks.forEach((pageLines) => {
    const stream = pdfPageStream(title, pageLines, 'winansi');
    objects.push(
      `${objects.length + 1} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj`
    );
  });

  return buildPdf(objects);
}

/**
 * 生成 PDF：font='standard' 用 Helvetica（WinAnsi 免嵌入，仅英文等可编码内容）；
 * 否则嵌入 LANG_PROFILES 解析的字体（Type0/Identity-H + ToUnicode），支持中文等多语言。
 */
function generateSimplePDF(
  title: string,
  content: string,
  font: PdfFontInput
): { buffer: Buffer; pages: number; cjkFont: boolean } {
  const encoding: PdfEncoding = font === 'standard' ? 'winansi' : 'identity';
  const lines = markdownToPdfLines(content, encoding);
  const pageChunks = chunkPdfLines(lines, title, encoding);

  if (font === 'standard') {
    return {
      buffer: buildStandardPdf(title, pageChunks),
      pages: pageChunks.length,
      cjkFont: false,
    };
  }

  // 收集全部用到码点（T0-3：标题与正文，非 BMP 字符按完整码点收集）
  // 每个码点分配一个 CID，ToUnicode 目标串写入完整 UTF-16BE，供 pdfjs 正确还原代理对
  const usedChars = new Set<string>();
  const addCodePoints = (text: string): void => {
    for (const ch of text) usedChars.add(ch);
  };
  addCodePoints(title);
  for (const line of lines) addCodePoints(line.text);
  const cidMap = buildCidMap(usedChars);

  const fontData = readFileSync(font.filePath);
  // T0-3：优先子集化嵌入（仅保留用到的字形；不支持的字形格式回退整份嵌入）
  const subset = subsetTrueTypeFont(fontData, cidMap);
  const embeddedFont = subset ? subset.data : fontData;
  const compressedFont = deflateSync(embeddedFont);
  const fontName = font.fontName;

  let cidToGidStream: Buffer | null = null;
  if (subset) {
    cidToGidStream = Buffer.alloc(subset.cidToGid.length * 2);
    subset.cidToGid.forEach((gid, cid) => {
      cidToGidStream!.writeUInt16BE(gid, cid * 2);
    });
  }

  // 对象编号规划：1 Catalog / 2 Pages / 3..2+P Page / 3+P Type0 / 4+P CIDFont /
  // 5+P FontDescriptor / 6+P FontFile2 / 7+P ToUnicode /
  // [8+P CIDToGIDMap（仅子集化成功时）] / 余下 Contents
  const pageCount = pageChunks.length;
  const type0Obj = 3 + pageCount;
  const cidFontObj = 4 + pageCount;
  const fontDescObj = 5 + pageCount;
  const fontFileObj = 6 + pageCount;
  const toUnicodeObj = 7 + pageCount;
  const cidToGidMapObj = 8 + pageCount;
  const contentsStart = pageCount + (subset ? 9 : 8);

  const objects: string[] = [];

  // 1: Catalog
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  // 2: Pages
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${Array.from(
      { length: pageCount },
      (_, i) => `${3 + i} 0 R`
    ).join(' ')}] /Count ${pageCount} >>\nendobj`
  );
  // 3..2+P: Page（Contents 从 contentsStart 起）
  for (let i = 0; i < pageCount; i++) {
    objects.push(
      `${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${type0Obj} 0 R >> >> /Contents ${contentsStart + i} 0 R >>\nendobj`
    );
  }
  // 3+P: Type0 字体（F1）
  objects.push(
    `${type0Obj} 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /${fontName} /Encoding /Identity-H /DescendantFonts [${cidFontObj} 0 R] /ToUnicode ${toUnicodeObj} 0 R >>\nendobj`
  );
  // 4+P: CIDFontType2（子集化时以 CIDToGIDMap 关联 CID → 子集字形）
  objects.push(
    `${cidFontObj} 0 obj\n<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${fontName} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${fontDescObj} 0 R /DW 1000${subset ? ` /CIDToGIDMap ${cidToGidMapObj} 0 R` : ''} >>\nendobj`
  );
  // 5+P: FontDescriptor
  objects.push(
    `${fontDescObj} 0 obj\n<< /Type /FontDescriptor /FontName /${fontName} /Flags 4 /FontBBox [-60 -210 1200 859] /ItalicAngle 0 /Ascent 859 /Descent -141 /CapHeight 859 /StemV 80 /FontFile2 ${fontFileObj} 0 R >>\nendobj`
  );
  // 6+P: FontFile2（FlateDecode 压缩 TTF）
  objects.push(
    `${fontFileObj} 0 obj\n<< /Length ${compressedFont.length} /Filter /FlateDecode /Length1 ${embeddedFont.length} >>\nstream\n${compressedFont.toString('latin1')}\nendstream\nendobj`
  );
  // 7+P: ToUnicode
  objects.push(
    `${toUnicodeObj} 0 obj\n<< /Length ${Buffer.byteLength(buildToUnicode(usedChars, cidMap), 'latin1')} >>\nstream\n${buildToUnicode(usedChars, cidMap)}\nendstream\nendobj`
  );
  // 8+P: CIDToGIDMap（仅子集化成功时；未用到的 CID 映射 .notdef）
  if (subset && cidToGidStream) {
    objects.push(
      `${cidToGidMapObj} 0 obj\n<< /Length ${cidToGidStream.length} >>\nstream\n${cidToGidStream.toString('latin1')}\nendstream\nendobj`
    );
  }
  // Contents 流（每页一个，编号 = 当前已 push 对象数 + 1）
  pageChunks.forEach((pageLines) => {
    const stream = pdfPageStream(title, pageLines, 'identity', cidMap);
    objects.push(
      `${objects.length + 1} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj`
    );
  });

  return { buffer: buildPdf(objects), pages: pageCount, cjkFont: true };
}

/**
 * 供其它工具复用的纯文本/Markdown → PDF Buffer 入口。
 * 复用 PDFTool 同一套语言识别、字体探测与内置 PDF 构建器；无可用字体时返回 null。
 */
export function generatePdfBufferFromText(
  title: string,
  content: string
): Buffer | null {
  const lang = resolveLanguage(undefined, content);
  const font = resolvePdfFont(lang, content);
  if (!font) return null;
  return generateSimplePDF(title || 'Untitled', content, font).buffer;
}

function countPdfPagesFromBuffer(buffer: Buffer): number {
  const text = buffer.toString('latin1');
  const pageMatches = text.match(/\/Type\s*\/Page(?!s)\b/g);
  if (pageMatches && pageMatches.length > 0) return pageMatches.length;
  const countMatch = text.match(/\/Count\s+(\d+)/);
  if (countMatch) return Number(countMatch[1]) || 1;
  return 1;
}

/**
 * 含 mermaid/公式时优先经 officecli 生成 docx（原生流程图/公式/表格/代码），
 * 再经 Office→PDF 导出引擎得到渲染版 PDF；任一环节不可用返回 null 回退内置生成器。
 */
async function tryGenerateRichPdf(
  title: string,
  content: string,
  outFile: string
): Promise<{ size: number; pages: number } | null> {
  if (!hasAdvancedMarkdown(content)) return null;
  if (!(await isOfficeCLIAvailable())) return null;
  let tempDir = '';
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-pdf-rich-'));
    const docx = await createWithOfficeCLI(title, content, 'docx', tempDir);
    const { exportOfficeToPdf } =
      await import('@openliri/infra/media/doc/officeExportService');
    const exported = await exportOfficeToPdf(docx.filePath, outFile);
    const buffer = readFileSync(outFile);
    return {
      size: exported.size || buffer.length,
      pages: countPdfPagesFromBuffer(buffer),
    };
  } catch (err) {
    logger.warn(
      'PDFTool: 高级 Markdown 经 Office 引擎渲染失败，回退内置 PDF 生成器',
      {
        error: err instanceof Error ? err.message : String(err),
      }
    );
    return null;
  } finally {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // @ignore-catch — 临时目录清理失败不掩盖主流程
      }
    }
  }
}

/** 清洗输出文件名（委托统一入口处理非法字符含全角，保留额外格式化） */
function sanitizePdfFileName(name: string): string {
  return (
    sanitizeFileNameBase(name)
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 120) || 'document'
  );
}

/** 确保文件名以 .pdf 结尾 */
function ensurePdfExt(name: string): string {
  return name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`;
}

export interface PdfToolSessionPort {
  /**
   * 存在活动 PDF 共享草稿会话时，把 organize 操作应用到草稿并返回工具结果；
   * 无活动会话/不处理时返回 null（调用方保持原有另存副本行为）。
   */
  applyFromTool(
    filePath: string,
    input: Record<string, unknown>,
    options?: { sourceToolUseId?: string }
  ): Promise<ToolResult | null>;
}

export class PDFTool extends BaseTool<Record<string, unknown>> {
  name = TOOL_NAME_CONSTANTS.pdf;
  private readonly resolveOutputDirOverride?: () => string;
  private readonly sessionToolPort?: PdfToolSessionPort;

  constructor(
    resolveOutputDirOverride?: () => string,
    sessionToolPort?: PdfToolSessionPort
  ) {
    super();
    this.resolveOutputDirOverride = resolveOutputDirOverride;
    this.sessionToolPort = sessionToolPort;
  }

  /**
   * 条件必填（2026-11-23，按 action）：
   * - generate ⇒ content 或 content_file 至少一个；
   * - extract / info ⇒ filepath。
   */
  override requiredAnyOfByOp = {
    generate: [['content'], ['content_file']],
  } as const;

  /**
   * PR-0（2026-10-23）：**混合工具**的风险声明 —— 同一工具不同 action 风险不同：
   * - `extract` / `info`（只读）：`read` ⇒ 免审批；
   * - `generate`（落盘）：`write` ⇒ 仍需审批。
   *
   * 背景（真机日志）：原 `inferRiskClass('pdf')` 不匹配任何关键词 ⇒ 兜底 `SHELL`
   * ⇒ 只读调用每次都要人工批准（实测同一会话 6 次）。
   */
  override riskClassFor(input: Record<string, unknown>): 'read' | 'write' {
    const action = input?.action;
    return action === 'generate' ||
      PDF_ORGANIZE_ACTIONS.includes(action as PdfOrganizeAction)
      ? 'write'
      : 'read';
  }

  /** 与 `riskClassFor` 保持一致（供能力派生与 lint:risk-consistency 校验） */
  override isReadOnly(input?: Record<string, unknown>): boolean {
    return this.riskClassFor(input ?? {}) === 'read';
  }

  /**
   * U-03（2026-10-19）：模型可见出参结构。
   * 仅 `generate` 有载荷；`extract` / `info` 本构建 **fail-closed**（无 `data`）。
   */
  override outputJsonSchema = {
    type: 'object',
    properties: {
      filename: { type: 'string', description: '产物文件名' },
      filePath: { type: 'string', description: '产物绝对路径' },
      sizeBytes: { type: 'number', description: '文件大小（字节）' },
      title: { type: 'string', description: 'PDF 标题' },
      language: { type: 'string', description: '文档语言' },
      pages: { type: 'number', description: '页数' },
      files: {
        type: 'array',
        description:
          '仅 action=split：拆分产物列表（每项含 filename/filePath/sizeBytes/pages/range）',
        items: {
          type: 'object',
          properties: {
            filename: { type: 'string' },
            filePath: { type: 'string' },
            sizeBytes: { type: 'number' },
            pages: { type: 'number' },
            range: { type: 'string' },
          },
          required: ['filename', 'filePath', 'sizeBytes', 'pages', 'range'],
        },
      },
    },
    required: [
      'filename',
      'filePath',
      'sizeBytes',
      'title',
      'language',
      'pages',
    ],
  };
  description =
    'Generate simple PDF documents from text content, or convert a local file directly to PDF, ' +
    'or edit/organize existing PDFs (merge / split / extract_pages / rotate / reorder / delete_pages / crop / insert_blank_page / insert_pages / watermark / page_numbers / set_metadata / duplicate_pages / text_overlay / image_overlay / fill_form / stamp / annotation / update_overlay / delete_overlay) with vector page copy. ' +
    'When the source content already exists on disk (e.g. a markdown/html/text file), ' +
    'you MUST pass content_file instead of reciting the full content — ' +
    'avoids output token explosion and long-content JSON truncation.' +
    // P4b（2026-10-16）：`extract` / `info` 本构建**未实现**（依赖未安装的 pdf-parse）
    // ⇒ 描述里不再宣称"支持读取/元数据"，并指向实际可用的替代工具（原先只写
    // "Also supports extract/info" ⇒ 模型会据此调用，拿到的却是假成功占位文本）。
    'Reading an existing PDF is NOT supported here: use file_read (auto-converted to ' +
    'Markdown) or media_pdf_extract instead.' +
    '注意：产物落在全局输出目录（~/.pyapp/output/），不属于任何项目、不会登记到「成果」面板；' +
    '若该 PDF 须归入某项目的交付物，请改用 write_project_file 写入该项目 output/。';
  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description:
        'Action: generate (create PDF from content), or edit/organize existing PDFs: merge (filepaths), split (filepath + split_ranges?), extract_pages/rotate/delete_pages/watermark/page_numbers/crop (filepath [+ pages]), insert_blank_page (filepath + after_page? + blank_count? + width/height?), insert_pages (filepath + source_filepath + pages? + after_page?), reorder (filepath + order), duplicate_pages (filepath + pages + after_page?), set_metadata (filepath + title/author/subject/keywords), text_overlay (filepath + text + page/x/y), image_overlay (filepath + image_path + page/x/y/width/height), fill_form (filepath + fields + flatten?), stamp (filepath + text + page/x/y/color/rotation?), annotation (filepath + annotation_type=highlight|note + page/x/y/width/height [+ text]), update_overlay (in active shared draft session: filepath + target_revision + style/position/text fields), delete_overlay (in active shared draft session: filepath + target_revision). Reading PDF text is NOT supported here — use media_pdf_extract or file_read instead.',
      required: true,
      enum: [
        'generate',
        'merge',
        'split',
        'extract_pages',
        'rotate',
        'reorder',
        'delete_pages',
        'crop',
        'insert_blank_page',
        'insert_pages',
        'watermark',
        'page_numbers',
        'set_metadata',
        'duplicate_pages',
        'text_overlay',
        'image_overlay',
        'fill_form',
        'stamp',
        'annotation',
        'update_overlay',
        'delete_overlay',
      ],
    },
    {
      name: 'title',
      type: 'string',
      description: 'PDF document title (required for generate)',
      required: false,
    },
    {
      name: 'content',
      type: 'string',
      description:
        'Text content to include in the PDF. Use only for small bodies. ' +
        'For large/existing documents prefer content_file path instead.',
      required: false,
    },
    {
      name: 'content_file',
      type: 'string',
      description:
        'Local file path (md/html/txt/docx etc.) to use as PDF content source. ' +
        'Strongly preferred over the content parameter for any non-trivial document — ' +
        '0 output tokens, no truncation risk.',
      required: false,
    },
    {
      name: 'filename',
      type: 'string',
      description: 'Output filename (required for generate)',
      required: false,
    },
    {
      name: 'filepath',
      type: 'string',
      description:
        'Path to an existing PDF file (for split/extract_pages/rotate/reorder/delete_pages/crop/insert_blank_page/insert_pages/watermark/page_numbers/set_metadata; reading PDF text here is unavailable — use media_pdf_extract or file_read)',
      required: false,
    },
    {
      name: 'filepaths',
      type: 'array',
      description:
        'For action=merge: array of existing PDF file paths to merge in order (at least 2)',
      required: false,
    },
    {
      name: 'pages',
      type: 'string',
      description:
        'For extract_pages/rotate/delete_pages/duplicate_pages/watermark/page_numbers/crop: 1-based page selection, e.g. "1-3", "1,4,7-9", "3-", "all" (default all for watermark/page_numbers/crop); for insert_pages: source PDF page selection (default all)',
      required: false,
    },
    {
      name: 'order',
      type: 'array',
      description:
        'For action=reorder: full 1-based page order permutation, e.g. [3,1,2]',
      required: false,
    },
    {
      name: 'split_ranges',
      type: 'array',
      description:
        'For action=split: array of page range strings, e.g. ["1-3", "4-6"]; omit to split into one PDF per page',
      required: false,
    },
    {
      name: 'top',
      type: 'number',
      description: 'For action=crop: top margin to remove in pt (default 0)',
      required: false,
    },
    {
      name: 'bottom',
      type: 'number',
      description: 'For action=crop: bottom margin to remove in pt (default 0)',
      required: false,
    },
    {
      name: 'left',
      type: 'number',
      description: 'For action=crop: left margin to remove in pt (default 0)',
      required: false,
    },
    {
      name: 'right',
      type: 'number',
      description: 'For action=crop: right margin to remove in pt (default 0)',
      required: false,
    },
    {
      name: 'source_filepath',
      type: 'string',
      description:
        'For action=insert_pages: path to the source PDF whose pages are inserted',
      required: false,
    },
    {
      name: 'after_page',
      type: 'number',
      description:
        'For insert_blank_page/insert_pages: insert after this 1-based target page (0 = insert at beginning; default append at end)',
      required: false,
    },
    {
      name: 'blank_count',
      type: 'number',
      description:
        'For action=insert_blank_page: number of blank pages to insert (default 1)',
      required: false,
    },
    {
      name: 'width',
      type: 'number',
      description:
        'For action=insert_blank_page: blank page width in pt (optional; defaults to adjacent page width)',
      required: false,
    },
    {
      name: 'height',
      type: 'number',
      description:
        'For action=insert_blank_page: blank page height in pt (optional; defaults to adjacent page height)',
      required: false,
    },
    {
      name: 'rotation',
      type: 'number',
      description:
        'For action=rotate: rotation degrees, multiple of 90 (90 / 180 / 270 / -90; default 90); for watermark: overlay rotation in degrees (default 45)',
      required: false,
    },
    {
      name: 'text',
      type: 'string',
      description: 'For action=watermark: watermark text (required)',
      required: false,
    },
    {
      name: 'font_size',
      type: 'number',
      description:
        'For watermark/page_numbers: font size in pt (watermark default 48, page_numbers default 10)',
      required: false,
    },
    {
      name: 'opacity',
      type: 'number',
      description:
        'For watermark/page_numbers: opacity 0–1 (watermark default 0.15, page_numbers default 1)',
      required: false,
    },
    {
      name: 'color',
      type: 'string',
      description:
        'For watermark/page_numbers: text color #RRGGBB or #RGB (watermark default #808080, page_numbers default #333333)',
      required: false,
    },
    {
      name: 'page_number_format',
      type: 'string',
      description:
        'For action=page_numbers: format template with {page} (or {n}) and {total} (or {N}), default "{page} / {total}"',
      required: false,
    },
    {
      name: 'position',
      type: 'string',
      description:
        'For action=page_numbers: placement bottom-center / bottom-right / bottom-left / top-center / top-right / top-left (default bottom-center)',
      required: false,
    },
    {
      name: 'margin',
      type: 'number',
      description: 'For action=page_numbers: page margin in pt (default 24)',
      required: false,
    },
    {
      name: 'start_number',
      type: 'number',
      description:
        'For action=page_numbers: starting number for selected pages (default 1)',
      required: false,
    },
    {
      name: 'author',
      type: 'string',
      description: 'For action=set_metadata: PDF author',
      required: false,
    },
    {
      name: 'subject',
      type: 'string',
      description: 'For action=set_metadata: PDF subject',
      required: false,
    },
    {
      name: 'keywords',
      type: 'array',
      description:
        'For action=set_metadata: PDF keywords array (or comma-separated string)',
      required: false,
    },
    {
      name: 'page',
      type: 'number',
      description:
        'For action=text_overlay/image_overlay: 1-based target page (default 1)',
      required: false,
    },
    {
      name: 'x',
      type: 'number',
      description:
        'For action=text_overlay/image_overlay: x coordinate in pt (default 72)',
      required: false,
    },
    {
      name: 'y',
      type: 'number',
      description:
        'For action=text_overlay/image_overlay: y coordinate in pt from bottom-left (default 72)',
      required: false,
    },
    {
      name: 'image_path',
      type: 'string',
      description:
        'For action=image_overlay: local PNG/JPEG image path to overlay',
      required: false,
    },
    {
      name: 'fields',
      type: 'object',
      description:
        'For action=fill_form: object mapping existing AcroForm text field names to string values',
      required: false,
    },
    {
      name: 'flatten',
      type: 'boolean',
      description:
        'For action=fill_form: flatten filled fields into page content (default false)',
      required: false,
    },
    {
      name: 'annotation_type',
      type: 'string',
      description:
        'For action=annotation/update_overlay: highlight (default) or note; note requires text',
      required: false,
      enum: ['highlight', 'note'],
    },
    ...PDF_OVERLAY_SCHEMA_PARAMS,
  ];

  override aliases = ['generate-pdf', 'pdftool'];
  override searchHint = 'Generate or manipulate PDF documents';

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    try {
      const { action, title, content, filename } = input as unknown as PDFInput;

      // 2026-11-28（11-26 盘点 §7.11）：声明面只保留 `generate`；`extract` / `info`
      // **仅作为旧调用/直调的入口**保留（命中即 fail-closed 并给出替代路径）
      const isDeclaredAction = action === 'generate';
      const isOrganizeAction = PDF_ORGANIZE_ACTIONS.includes(
        action as PdfOrganizeAction
      );
      const isLegacyAction = action === 'extract' || action === 'info';
      if (!isDeclaredAction && !isOrganizeAction && !isLegacyAction) {
        return pdfFailure(
          'action must be one of: generate / merge / split / extract_pages / rotate / reorder / delete_pages / duplicate_pages / crop / insert_blank_page / insert_pages / watermark / page_numbers / set_metadata / text_overlay / image_overlay / fill_form / stamp / annotation / update_overlay / delete_overlay（extract / info 本构建不可用，读取 PDF 请用 media_pdf_extract 或 file_read）'
        );
      }
      if (isOrganizeAction) {
        const sessionTarget =
          typeof input['filepath'] === 'string' && input['filepath'].trim()
            ? resolve(input['filepath'])
            : action === 'merge' &&
                Array.isArray(input.filepaths) &&
                typeof input.filepaths[0] === 'string' &&
                input.filepaths[0].trim()
              ? resolve(input.filepaths[0])
              : '';
        if (this.sessionToolPort && action !== 'split' && sessionTarget) {
          const delegated = await this.sessionToolPort.applyFromTool(
            sessionTarget,
            input,
            {
              ...(context?.toolUseId
                ? { sourceToolUseId: context.toolUseId }
                : {}),
            }
          );
          if (delegated) return delegated;
        }
        return this.executeOrganize(
          action as PdfOrganizeAction,
          input as Record<string, unknown>
        );
      }

      switch (action) {
        case 'generate': {
          // content 或 content_file 至少一个：内容在磁盘必须优先 content_file（0 输出 token）
          const hasContent =
            typeof content === 'string' && content.trim().length > 0;
          const hasContentFile =
            typeof (input as unknown as { content_file?: string })
              .content_file === 'string' &&
            (input as unknown as { content_file?: string }).content_file!.trim()
              .length > 0;
          if (!hasContent && !hasContentFile) {
            return pdfFailure(
              'content 或 content_file 必须提供一个（generate 需要正文内容，content_file 从本地文件读取可避免复述长内容导致 token 爆炸）'
            );
          }

          // content_file 优先：md/html/txt/docx 等经 ConverterEngine 转 md；纯文本兜底 readFileSync
          let effectiveContent: string;
          if (hasContentFile && !hasContent) {
            const src = resolve(
              (input as unknown as { content_file: string }).content_file
            );
            if (!existsSync(src)) {
              return pdfFailure(
                `content_file 指定的文件不存在: ${src}`,
                'not_found'
              );
            }
            try {
              effectiveContent = await readFileAsMarkdown(src);
              logger.info('PDFTool: content_file 读取成功', {
                src,
                length: effectiveContent.length,
              });
            } catch (e) {
              return pdfFailure(
                `content_file 读取失败: ${src}（${e instanceof Error ? e.message : String(e)}）`
              );
            }
          } else {
            effectiveContent = content as string;
          }

          const docTitle = title || 'Untitled';
          // 输出目录（~/.pyapp/output/）
          const { resolveOutputDir } =
            await import('@openliri/infra/environment');
          const outputDir = resolveOutputDir();
          if (!existsSync(outputDir)) {
            mkdirSync(outputDir, { recursive: true });
          }
          const safeName = ensurePdfExt(
            sanitizePdfFileName(filename || `document-${Date.now()}.pdf`)
          );
          const outFile = join(outputDir, safeName);

          // 多语言解析（通用设置→系统语言→内容检测）
          const lang = resolveLanguage(undefined, effectiveContent);

          // 含流程图/公式时优先走 Office 引擎完整渲染（图表/OMML/表格/代码）
          const richPdf = await tryGenerateRichPdf(
            docTitle,
            effectiveContent,
            outFile
          );
          if (richPdf) {
            logger.info('PDF 生成成功（Office 引擎渲染）', {
              outFile,
              lang,
              pages: richPdf.pages,
              sizeBytes: richPdf.size,
            });
            return {
              success: true,
              data: {
                filename: safeName,
                filePath: outFile,
                sizeBytes: richPdf.size,
                title: docTitle,
                language: lang,
                pages: richPdf.pages,
              },
              output: `PDF generated: "${safeName}" (${richPdf.size} bytes, ${richPdf.pages} page${richPdf.pages > 1 ? 's' : ''}, language: ${lang}, Office 引擎渲染)\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`,
            };
          }

          // 回退内置 PDF 生成器：按语言选字体
          const font = resolvePdfFont(lang, effectiveContent);
          if (!font) {
            return pdfFailure(
              `PDF 生成失败：语言 ${lang} 无可用字体（候选字体探测全部失败），已中止生成`,
              'env_unavailable'
            );
          }
          const { buffer, pages, cjkFont } = generateSimplePDF(
            docTitle,
            effectiveContent,
            font
          );
          writeFileSync(outFile, buffer);

          logger.info('PDF 生成成功', {
            outFile,
            lang,
            pages,
            sizeBytes: buffer.length,
            embeddedFont: cjkFont,
          });

          return {
            success: true,
            data: {
              filename: safeName,
              filePath: outFile,
              sizeBytes: buffer.length,
              title: docTitle,
              language: lang,
              pages,
            },
            output: `PDF generated: "${safeName}" (${buffer.length} bytes, ${pages} page${pages > 1 ? 's' : ''}, language: ${lang}${cjkFont ? ', CJK 字体嵌入' : ', 标准字体免嵌入'})\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`,
          };
        }

        case 'extract': {
          // 2026-12-03：先判"本构建不支持"，再谈参数缺失 —— 否则 `pdf {action:"info"}`
          // 会得到 "filepath is required"（tool_error），误导模型以为补参数即可成功，
          // 实际该能力在本构建不存在（应为 env_unavailable + 替代路径，INV-EC-O2/A4）。
          //
          // P4b（2026-10-16）：原实现返回 `success: true` + 占位文本
          // （`text: '[PDF text extraction requires a PDF parsing library]'`）—— 属**假成功**
          // （CS04：模型会把占位符当成提取结果）⇒ 改为 **fail-closed** 并给出可用替代路径。
          return pdfFailure(
            'PDF text extraction is not available in this build (the pdf-parse library is not installed). ' +
              'Use `media_pdf_extract` to extract text from a PDF, or `file_read` (PDF is converted to Markdown automatically).',
            'env_unavailable'
          );
        }

        case 'info': {
          // 2026-12-03：同上 —— 能力缺失优先于参数校验，避免"补 filepath 就能成功"的误导。
          // P4b（2026-10-16）：原为 `success: true` + `pages: 'unknown'`（假成功）⇒ fail-closed。
          return pdfFailure(
            'PDF metadata is not available in this build (the pdf-parse library is not installed). ' +
              'Use `file_read` to read the PDF content (converted to Markdown).',
            'env_unavailable'
          );
        }

        default:
          return pdfFailure(`Unhandled action: ${action}`);
      }
    } catch (error) {
      return pdfFailure(
        `PDF tool failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async parsePagesSpec(
    buffer: Buffer,
    spec: unknown,
    allowDefaultAll: boolean
  ): Promise<number[] | 'all'> {
    if (
      spec === undefined ||
      spec === null ||
      (typeof spec === 'string' && spec.trim() === '')
    ) {
      if (allowDefaultAll) return 'all';
      throw new PdfPageOperationError('INVALID_ARGUMENT', 'pages 不能为空');
    }
    if (typeof spec !== 'string') {
      throw new PdfPageOperationError('INVALID_ARGUMENT', 'pages 必须是字符串');
    }
    const trimmed = spec.trim();
    if (trimmed === 'all' || trimmed === '*') return 'all';
    const total = await getPdfPageCount(buffer);
    const selection = parsePdfPageSelection(trimmed, total);
    if (!selection.pages) {
      throw new PdfPageOperationError(
        'PAGE_RANGE_INVALID',
        selection.error ?? `页码范围解析失败: ${trimmed}`
      );
    }
    return selection.pages;
  }

  private async executeOrganize(
    action: PdfOrganizeAction,
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    try {
      const rawPaths =
        action === 'merge'
          ? Array.isArray(input.filepaths)
            ? input.filepaths.filter(
                (item): item is string => typeof item === 'string'
              )
            : []
          : typeof input.filepath === 'string'
            ? [input.filepath]
            : [];
      if (action === 'merge' && rawPaths.length < 2) {
        return pdfFailure('merge 需要 filepaths 提供至少 2 个 PDF 路径');
      }
      if (action !== 'merge' && rawPaths.length !== 1) {
        return pdfFailure(`${action} 需要 filepath 指定一个 PDF 文件`);
      }
      const sourcePaths = rawPaths.map((p) => resolve(p));
      const buffers: Buffer[] = [];
      for (const sourcePath of sourcePaths) {
        if (!existsSync(sourcePath)) {
          return pdfFailure(`PDF 文件不存在: ${sourcePath}`, 'not_found');
        }
        buffers.push(readFileSync(sourcePath));
      }

      const sourceBuffer = buffers[0];
      if (action === 'split') {
        return await this.executeSplit(sourcePaths[0], sourceBuffer, input);
      }
      const protectedPaths = [...sourcePaths];
      let resultBuffer: Buffer;
      switch (action) {
        case 'merge':
          resultBuffer = await mergePdfBuffers(buffers);
          break;
        case 'extract_pages': {
          const spec = input.pages;
          if (typeof spec !== 'string' || spec.trim() === '') {
            return pdfFailure('extract_pages 需要 pages 指定页码范围');
          }
          const sliced = await slicePdfPagesBuffer(sourceBuffer, spec);
          resultBuffer = sliced.buffer;
          break;
        }
        case 'rotate': {
          const selected = await this.parsePagesSpec(
            sourceBuffer,
            input.pages,
            true
          );
          const rotation =
            input.rotation === undefined ? 90 : Number(input.rotation);
          resultBuffer = await rotatePdfPagesBuffer(
            sourceBuffer,
            selected,
            rotation
          );
          break;
        }
        case 'reorder': {
          if (!Array.isArray(input.order) || input.order.length === 0) {
            return pdfFailure('reorder 需要 order 提供完整页序数组');
          }
          const order = input.order.map((n) => Number(n));
          resultBuffer = await reorderPdfPagesBuffer(sourceBuffer, order);
          break;
        }
        case 'delete_pages': {
          const spec = input.pages;
          if (typeof spec !== 'string' || spec.trim() === '') {
            return pdfFailure('delete_pages 需要 pages 指定要删除的页码');
          }
          const selected = await this.parsePagesSpec(sourceBuffer, spec, false);
          if (selected === 'all') {
            return pdfFailure('delete_pages 不能删除全部页面');
          }
          resultBuffer = await deletePdfPagesBuffer(sourceBuffer, selected);
          break;
        }
        case 'watermark': {
          const text = typeof input.text === 'string' ? input.text : '';
          if (!text.trim()) {
            return pdfFailure('watermark 需要 text 指定水印文本');
          }
          const selected = await this.parsePagesSpec(
            sourceBuffer,
            input.pages,
            true
          );
          resultBuffer = await addPdfWatermarkBuffer(sourceBuffer, {
            text,
            pages: selected,
            fontSize:
              typeof input.font_size === 'number' ? input.font_size : undefined,
            opacity:
              typeof input.opacity === 'number' ? input.opacity : undefined,
            rotation:
              typeof input.rotation === 'number' ? input.rotation : undefined,
            color: typeof input.color === 'string' ? input.color : undefined,
          });
          break;
        }
        case 'page_numbers': {
          const selected = await this.parsePagesSpec(
            sourceBuffer,
            input.pages,
            true
          );
          const position =
            typeof input.position === 'string' && input.position.trim()
              ? (input.position.trim() as PdfPageNumberPosition)
              : undefined;
          resultBuffer = await addPdfPageNumbersBuffer(sourceBuffer, {
            pages: selected,
            format:
              typeof input.page_number_format === 'string'
                ? input.page_number_format
                : undefined,
            fontSize:
              typeof input.font_size === 'number' ? input.font_size : undefined,
            opacity:
              typeof input.opacity === 'number' ? input.opacity : undefined,
            color: typeof input.color === 'string' ? input.color : undefined,
            margin: typeof input.margin === 'number' ? input.margin : undefined,
            startNumber:
              typeof input.start_number === 'number'
                ? input.start_number
                : undefined,
            position,
          });
          break;
        }
        case 'set_metadata': {
          const patch: PdfMetadataPatch = {};
          if (typeof input.title === 'string') patch.title = input.title;
          if (typeof input.author === 'string') patch.author = input.author;
          if (typeof input.subject === 'string') patch.subject = input.subject;
          if (Array.isArray(input.keywords)) {
            patch.keywords = input.keywords
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean);
          } else if (typeof input.keywords === 'string') {
            patch.keywords = input.keywords
              .split(/[,，]/)
              .map((item) => item.trim())
              .filter(Boolean);
          } else if (input.keywords !== undefined) {
            return pdfFailure('keywords 必须是字符串数组或逗号分隔字符串');
          }
          if (Object.keys(patch).length === 0) {
            return pdfFailure(
              'set_metadata 至少需要 title / author / subject / keywords 之一'
            );
          }
          resultBuffer = await updatePdfMetadataBuffer(sourceBuffer, patch);
          break;
        }
        case 'update_overlay':
        case 'delete_overlay':
          return pdfFailure(
            `${action} 仅支持在活动 PDF 共享草稿会话中操作已有叠加对象（请先创建或打开草稿会话并传入 target_revision）`
          );
        case 'text_overlay':
        case 'image_overlay':
        case 'fill_form':
        case 'stamp':
        case 'annotation':
          resultBuffer = await applyPdfOverlayAction(
            action as PdfOverlayAction,
            sourceBuffer,
            input
          );
          break;
        case 'crop': {
          const selected = await this.parsePagesSpec(
            sourceBuffer,
            input.pages,
            true
          );
          resultBuffer = await cropPdfPagesBuffer(sourceBuffer, {
            pages: selected,
            top: typeof input.top === 'number' ? input.top : undefined,
            bottom: typeof input.bottom === 'number' ? input.bottom : undefined,
            left: typeof input.left === 'number' ? input.left : undefined,
            right: typeof input.right === 'number' ? input.right : undefined,
          });
          break;
        }
        case 'duplicate_pages': {
          const selected = await this.parsePagesSpec(
            sourceBuffer,
            input.pages,
            false
          );
          resultBuffer = await duplicatePdfPagesBuffer(
            sourceBuffer,
            selected,
            typeof input.after_page === 'number' ? input.after_page : undefined
          );
          break;
        }
        case 'insert_blank_page': {
          resultBuffer = await insertBlankPagesBuffer(sourceBuffer, {
            afterPage:
              typeof input.after_page === 'number'
                ? input.after_page
                : undefined,
            count:
              typeof input.blank_count === 'number'
                ? input.blank_count
                : undefined,
            width: typeof input.width === 'number' ? input.width : undefined,
            height: typeof input.height === 'number' ? input.height : undefined,
          });
          break;
        }
        case 'insert_pages': {
          const sourceRaw =
            typeof input.source_filepath === 'string'
              ? input.source_filepath.trim()
              : '';
          if (!sourceRaw) {
            return pdfFailure(
              'insert_pages 需要 source_filepath 指定源 PDF 文件'
            );
          }
          const sourcePath = resolve(sourceRaw);
          if (!existsSync(sourcePath)) {
            return pdfFailure(`源 PDF 文件不存在: ${sourcePath}`, 'not_found');
          }
          protectedPaths.push(sourcePath);
          const otherBuffer = readFileSync(sourcePath);
          const selected = await this.parsePagesSpec(
            otherBuffer,
            input.pages,
            true
          );
          resultBuffer = await insertPdfPagesBuffer(sourceBuffer, otherBuffer, {
            pages: selected,
            afterPage:
              typeof input.after_page === 'number'
                ? input.after_page
                : undefined,
          });
          break;
        }
        default:
          throw new PdfPageOperationError(
            'INVALID_ARGUMENT',
            `不支持的页面操作: ${String(action)}`
          );
      }

      const outputDir = this.resolveOutputDirOverride
        ? this.resolveOutputDirOverride()
        : (await import('@openliri/infra/environment')).resolveOutputDir();
      if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
      const baseName = sanitizePdfFileName(
        basename(sourcePaths[0], extname(sourcePaths[0]))
      );
      const suffixMap: Record<PdfOrganizeAction, string> = {
        merge: 'merged',
        split: 'split',
        extract_pages: 'pages',
        rotate: 'rotated',
        reorder: 'reordered',
        delete_pages: 'deleted',
        duplicate_pages: 'duplicated',
        crop: 'cropped',
        insert_blank_page: 'inserted',
        insert_pages: 'inserted',
        watermark: 'watermarked',
        page_numbers: 'numbered',
        set_metadata: 'metadata',
        text_overlay: 'overlay',
        image_overlay: 'image-overlay',
        update_overlay: 'updated',
        delete_overlay: 'deleted',
        fill_form: 'form-filled',
        stamp: 'stamped',
        annotation: 'annotated',
      };
      const defaultName = `${baseName}-${suffixMap[action]}.pdf`;
      const safeName = ensurePdfExt(
        sanitizePdfFileName(
          typeof input.filename === 'string' && input.filename.trim()
            ? input.filename
            : defaultName
        )
      );
      const outFile = join(outputDir, safeName);
      if (
        protectedPaths.some((sourcePath) => resolve(outFile) === sourcePath)
      ) {
        return pdfFailure('输出路径不能覆盖源 PDF 文件，请指定其他 filename');
      }
      writeFileSync(outFile, resultBuffer);
      const pages = await getPdfPageCount(resultBuffer);
      logger.info('PDF 页面操作成功', {
        action,
        outFile,
        pages,
        sizeBytes: resultBuffer.length,
      });
      return {
        success: true,
        data: {
          filename: safeName,
          filePath: outFile,
          sizeBytes: resultBuffer.length,
          title: safeName.replace(/\.pdf$/i, ''),
          language: 'und',
          pages,
        },
        output: `PDF ${action}: "${safeName}" (${resultBuffer.length} bytes, ${pages} page${pages > 1 ? 's' : ''})\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`,
      };
    } catch (error) {
      logger.warn('PDF 页面操作失败', {
        action,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof PdfPageOperationError) {
        return pdfFailure(
          `PDF 页面操作失败（${error.code}）：${error.message}`
        );
      }
      return pdfFailure(
        `PDF 页面操作失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async executeSplit(
    sourcePath: string,
    sourceBuffer: Buffer,
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    try {
      let ranges: string[] | undefined;
      if (input.split_ranges !== undefined) {
        if (
          !Array.isArray(input.split_ranges) ||
          input.split_ranges.some((item) => typeof item !== 'string')
        ) {
          return pdfFailure(
            'split_ranges 必须是页码范围字符串数组，如 ["1-3", "4-6"]'
          );
        }
        ranges = input.split_ranges as string[];
      }
      const parts = await splitPdfPagesBuffer(sourceBuffer, ranges);
      const outputDir = this.resolveOutputDirOverride
        ? this.resolveOutputDirOverride()
        : (await import('@openliri/infra/environment')).resolveOutputDir();
      if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
      const rawStem =
        typeof input.filename === 'string' && input.filename.trim()
          ? input.filename
          : basename(sourcePath, extname(sourcePath));
      const stem =
        sanitizePdfFileName(rawStem).replace(/\.pdf$/i, '') || 'document';
      const files: Array<{
        filename: string;
        filePath: string;
        sizeBytes: number;
        pages: number;
        range: string;
      }> = [];
      let totalPages = 0;
      let totalBytes = 0;
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index]!;
        const fileName = `${stem}-part${index + 1}.pdf`;
        const filePath = join(outputDir, fileName);
        if (resolve(filePath) === resolve(sourcePath)) {
          return pdfFailure('输出路径不能覆盖源 PDF 文件，请指定其他 filename');
        }
        writeFileSync(filePath, part.buffer);
        totalPages += part.pageCount;
        totalBytes += part.buffer.length;
        files.push({
          filename: fileName,
          filePath,
          sizeBytes: part.buffer.length,
          pages: part.pageCount,
          range: part.range,
        });
      }
      logger.info('PDF 拆分成功', {
        sourcePath,
        parts: files.length,
        totalPages,
      });
      const listed = files
        .map(
          (file) =>
            `- ${file.filename}（${file.range}，${file.pages} 页，${file.sizeBytes} bytes）`
        )
        .join('\n');
      return {
        success: true,
        data: {
          filename: files[0]!.filename,
          filePath: files[0]!.filePath,
          sizeBytes: totalBytes,
          title: stem,
          language: 'und',
          pages: totalPages,
          files,
        },
        output: `PDF split: ${files.length} part${files.length > 1 ? 's' : ''} (${totalPages} page${totalPages > 1 ? 's' : ''})\n${listed}\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`,
      };
    } catch (error) {
      logger.warn('PDF 拆分失败', {
        sourcePath,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof PdfPageOperationError) {
        return pdfFailure(
          `PDF 页面操作失败（${error.code}）：${error.message}`
        );
      }
      return pdfFailure(
        `PDF 页面操作失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

export function createPDFTool(deps?: {
  resolveOutputDir?: () => string;
  sessionToolPort?: PdfToolSessionPort;
}): PDFTool {
  return new PDFTool(deps?.resolveOutputDir, deps?.sessionToolPort);
}
