// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdfTextLayer — PDF 文本层结构化抽取（逐页 blocks / tables / 字符数）。
 *
 * 与既有实现的分工（避免第二套 PDF 解析）：
 * - `PdfConverter`（tool-office）：把全文拼成 Markdown / 逐页字符串，供 `file_read`；
 * - `PdfPageExtractor`（本目录）：把页面渲染成图片，供预览 / OCR / 视觉；
 * - 本模块：只读**文本层**，但保留**几何信息**（行 bbox、列起点），因此能给出
 *   逐页 `blocks[]` 与启发式 `tables[]` —— 这是 `media_pdf_extract` 的 `mode=auto`
 *   判定"哪页文本稀疏、需要 OCR"的唯一依据。
 *
 * pdfjs 加载方式（require → `loadExternal`）为全仓唯一入口：`PdfDocumentExtractor` 与
 * 旧 `PdfConverter` 均复用本模块，不再各自维护 pdfjs 加载逻辑。
 */

import * as fs from 'fs';
import * as path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { PDF_SPARSE_TEXT_DENSITY_THRESHOLD } from '@openliri/infra/constants';
import { resolvePdfjsCMapBaseUrl } from './pdfjsCMap';
import {
  loadExternal,
  resolvePdfjsDistPath,
} from '@openliri/infra/utils/externalDeps';

const logger = getLogger('media:pdf-text-layer');

/** 同一行的基线容差（pt）——不同字号的上下标仍归入一行 */
const LINE_Y_TOLERANCE = 3;
/** 列起点对齐容差（pt）——超过即视为不同列 */
const CELL_ALIGN_TOLERANCE = 12;
/** 判定为表格所需的最少连续行数（<3 行更可能是两栏正文的碎片） */
const MIN_TABLE_ROWS = 3;

export interface PdfTextBlock {
  text: string;
  /** `[x, y, width, height]`，单位 pt，原点在页面左上角 */
  bbox: [number, number, number, number];
}

export interface PdfTable {
  rows: string[][];
  bbox: [number, number, number, number];
}

export interface PdfTextPage {
  pageNumber: number;
  width: number;
  height: number;
  charCount: number;
  blocks: PdfTextBlock[];
  tables: PdfTable[];
}

/** 文本层解析句柄：先拿总页数，再按选择抽页（避免为"all"二次加载文档） */
export interface PdfTextDocumentHandle {
  totalPages: number;
  extractPages(pages: readonly number[]): Promise<PdfTextPage[]>;
  close(): Promise<void>;
}

interface PdfjsPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: unknown[] }>;
  cleanup?: () => void;
}

interface PdfjsDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfjsPage>;
  destroy?: () => Promise<void>;
}

interface PdfjsModule {
  getDocument(params: Record<string, unknown>): {
    promise: Promise<PdfjsDocument>;
  };
}

interface RawTextItem {
  str: string;
  x: number;
  /** PDF 用户空间基线（原点在左下角） */
  y: number;
  width: number;
  height: number;
}

interface PdfLine {
  text: string;
  cells: string[];
  cellStarts: number[];
  bbox: [number, number, number, number];
}

let pdfjsModule: PdfjsModule | null = null;
let cMapUrl: string | undefined;
let loadError: Error | null = null;
let loadAttempted = false;

function ensurePdfjsLoaded(): void {
  if (loadAttempted) return;
  loadAttempted = true;
  try {
    pdfjsModule = require('pdfjs-dist/legacy/build/pdf') as PdfjsModule;
    const distPath = path.dirname(require.resolve('pdfjs-dist/package.json'));
    // 2026-12-13：不能用 file:// URL（见 `pdfjsCMap.ts`：node 侧工厂按路径读，file:// 会 ENOENT）
    cMapUrl = resolvePdfjsCMapBaseUrl(path.resolve(distPath, 'cmaps'));
    return;
  } catch (primaryError) {
    logger.warn(
      'PdfTextLayer · 标准 require 加载 pdfjs 失败，改用 externalDeps',
      {
        error: String(primaryError),
      }
    );
  }
  try {
    pdfjsModule = loadExternal('pdfjs-dist/legacy/build/pdf') as PdfjsModule;
    cMapUrl = resolvePdfjsCMapBaseUrl(
      path.resolve(resolvePdfjsDistPath(), 'cmaps')
    );
  } catch (fallbackError) {
    // @ignore-catch — 失败原因已存入 loadError，由 openPdfTextDocument 统一抛出可行动错误
    loadError = new Error(
      `PDF 文本层解析依赖 pdfjs-dist 不可用。运行: bun add pdfjs-dist。原始错误: ${String(fallbackError)}`
    );
  }
}

function toRawItems(items: readonly unknown[]): RawTextItem[] {
  const out: RawTextItem[] = [];
  for (const item of items) {
    const raw = item as {
      str?: unknown;
      width?: unknown;
      height?: unknown;
      transform?: unknown;
    };
    if (typeof raw.str !== 'string' || raw.str.length === 0) continue;
    if (!Array.isArray(raw.transform) || raw.transform.length < 6) continue;
    const transform = raw.transform as number[];
    const x = Number(transform[4]);
    const y = Number(transform[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push({
      str: raw.str,
      x,
      y,
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
    });
  }
  return out;
}

function toLine(items: RawTextItem[], pageHeight: number): PdfLine {
  const ordered = [...items].sort((a, b) => a.x - b.x);
  const lineHeight = Math.max(...ordered.map((i) => i.height), 1);
  const cellGap = Math.max(20, lineHeight * 2);

  const cells: string[] = [];
  const cellStarts: number[] = [];
  let text = '';
  let cellText = '';
  let cellStart = ordered[0]?.x ?? 0;
  let prevEnd: number | undefined;

  for (const item of ordered) {
    const gap = prevEnd === undefined ? 0 : item.x - prevEnd;
    if (text.length > 0 && gap > 1) text += ' ';
    text += item.str;

    if (prevEnd !== undefined && gap > cellGap) {
      cells.push(cellText.trim());
      cellStarts.push(cellStart);
      cellText = item.str;
      cellStart = item.x;
    } else {
      cellText += (cellText.length > 0 && gap > 1 ? ' ' : '') + item.str;
    }
    prevEnd = item.x + item.width;
  }
  cells.push(cellText.trim());
  cellStarts.push(cellStart);

  const minX = Math.min(...ordered.map((i) => i.x));
  const maxX = Math.max(...ordered.map((i) => i.x + i.width));
  const minBaseline = Math.min(...ordered.map((i) => i.y));
  const maxTop = Math.max(...ordered.map((i) => i.y + i.height));
  const top = Math.max(0, pageHeight - maxTop);
  const bbox: [number, number, number, number] = [
    minX,
    top,
    Math.max(1, maxX - minX),
    Math.max(1, maxTop - minBaseline),
  ];
  return { text: text.trim(), cells, cellStarts, bbox };
}

function groupIntoLines(
  items: readonly RawTextItem[],
  pageHeight: number
): PdfLine[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const groups: RawTextItem[][] = [];
  let current: RawTextItem[] = [];
  let currentY = Number.NaN;
  for (const item of sorted) {
    if (current.length === 0) {
      current = [item];
      currentY = item.y;
      continue;
    }
    if (Math.abs(item.y - currentY) <= LINE_Y_TOLERANCE) {
      current.push(item);
    } else {
      groups.push(current);
      current = [item];
      currentY = item.y;
    }
  }
  if (current.length > 0) groups.push(current);
  return groups
    .map((group) => toLine(group, pageHeight))
    .filter((line) => line.text.length > 0);
}

function startsAligned(a: PdfLine, b: PdfLine): boolean {
  return a.cellStarts.every(
    (start, i) => Math.abs(start - b.cellStarts[i]!) <= CELL_ALIGN_TOLERANCE
  );
}

/**
 * 两列表格与"双栏正文"在几何上几乎一样；用**单元格平均长度**区分：
 * 正文列是整句（长），表格单元多为短语/数字（短）。多列表格不受此限。
 */
function looksLikeTable(run: readonly PdfLine[]): boolean {
  if (run[0]!.cells.length >= 3) return true;
  let total = 0;
  let count = 0;
  for (const line of run) {
    for (const cell of line.cells) {
      total += cell.length;
      count++;
    }
  }
  return count > 0 && total / count <= 20;
}

function detectTableRuns(lines: readonly PdfLine[]): PdfLine[][] {
  const runs: PdfLine[][] = [];
  let current: PdfLine[] = [];
  for (const line of lines) {
    const prev = current[current.length - 1];
    const joinable =
      prev !== undefined &&
      line.cells.length === prev.cells.length &&
      line.cells.length >= 2 &&
      startsAligned(prev, line);
    if (joinable) {
      current.push(line);
      continue;
    }
    if (current.length >= MIN_TABLE_ROWS && looksLikeTable(current)) {
      runs.push(current);
    }
    current = line.cells.length >= 2 ? [line] : [];
  }
  if (current.length >= MIN_TABLE_ROWS && looksLikeTable(current)) {
    runs.push(current);
  }
  return runs;
}

function unionBbox(
  lines: readonly PdfLine[]
): [number, number, number, number] {
  const minX = Math.min(...lines.map((l) => l.bbox[0]));
  const minY = Math.min(...lines.map((l) => l.bbox[1]));
  const maxX = Math.max(...lines.map((l) => l.bbox[0] + l.bbox[2]));
  const maxY = Math.max(...lines.map((l) => l.bbox[1] + l.bbox[3]));
  return [minX, minY, maxX - minX, maxY - minY];
}

/**
 * 把一页的 pdfjs 文本项整理成 `{blocks, tables, charCount}`（**纯函数**，供单测）。
 *
 * 表格行会从 `blocks` 中移除，避免同一内容在 blocks 与 tables 里出现两次。
 */
export function buildPdfPageStructure(
  items: readonly unknown[],
  pageHeight: number
): Pick<PdfTextPage, 'blocks' | 'tables' | 'charCount'> {
  const lines = groupIntoLines(
    toRawItems(items),
    Number.isFinite(pageHeight) ? pageHeight : 0
  );
  const charCount = lines.reduce((sum, line) => sum + line.text.length, 0);
  const tableRuns = detectTableRuns(lines);
  const tableLines = new Set<PdfLine>();
  for (const run of tableRuns) for (const line of run) tableLines.add(line);

  return {
    charCount,
    blocks: lines
      .filter((line) => !tableLines.has(line))
      .map((line) => ({ text: line.text, bbox: line.bbox })),
    tables: tableRuns.map((run) => ({
      rows: run.map((line) => line.cells),
      bbox: unionBbox(run),
    })),
  };
}

/**
 * 该页文本层是否"稀疏"（`mode=auto` 落 OCR 的判据）。
 *
 * 纯函数：只看字符数与页面面积，不依赖文件/模型。
 */
export function isSparseTextPage(
  page: Pick<PdfTextPage, 'charCount' | 'width' | 'height'>,
  threshold: number = PDF_SPARSE_TEXT_DENSITY_THRESHOLD
): boolean {
  if (page.charCount < 8) return true;
  const area = page.width * page.height;
  if (!(area > 0)) return false;
  return page.charCount / (area / 10000) < threshold;
}

/**
 * 打开 PDF 的文本层句柄（一次加载文档，多次按页抽取）。
 *
 * 失败语义（fail-closed）：文件不存在 / pdfjs 不可用 ⇒ 抛错并带可行动说明，
 * 不返回空页数组（空页数组会被上层误判为"扫描件"而静默走 OCR）。
 */
export async function openPdfTextDocument(
  pdfPath: string
): Promise<PdfTextDocumentHandle> {
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF 文件不存在: ${pdfPath}`);
  }
  return openPdfTextDocumentFromBuffer(fs.readFileSync(pdfPath));
}

/** buffer 级统一 PDF 文本层入口（供旧 PdfConverter 收敛复用）。 */
export async function openPdfTextDocumentFromBuffer(
  buffer: Buffer
): Promise<PdfTextDocumentHandle> {
  ensurePdfjsLoaded();
  if (!pdfjsModule) {
    throw new Error(
      loadError?.message ?? 'PDF 文本层解析不可用：pdfjs-dist 未加载'
    );
  }

  const data = new Uint8Array(buffer);
  const doc = await pdfjsModule.getDocument({
    data,
    disableFontFace: true,
    cMapUrl,
    cMapPacked: true,
  }).promise;

  return {
    totalPages: doc.numPages,
    async extractPages(pages: readonly number[]): Promise<PdfTextPage[]> {
      const out: PdfTextPage[] = [];
      for (const pageNumber of pages) {
        if (
          !Number.isInteger(pageNumber) ||
          pageNumber < 1 ||
          pageNumber > doc.numPages
        ) {
          throw new Error(
            `页码越界：请求第 ${pageNumber} 页，但 PDF 共 ${doc.numPages} 页`
          );
        }
        const page = await doc.getPage(pageNumber);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const structure = buildPdfPageStructure(content.items, viewport.height);
        out.push({
          pageNumber,
          width: viewport.width,
          height: viewport.height,
          ...structure,
        });
        page.cleanup?.();
      }
      return out;
    },
    async close(): Promise<void> {
      try {
        await doc.destroy?.();
      } catch (error) {
        logger.warn('PdfTextLayer · 关闭文档失败', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
