/**
 * PDF → Office（docx / xlsx / pptx）转换（2026-12-25）。
 *
 * 基于 infra `PdfTextLayer` 的文本层结构（blocks / tables / bbox）重建内容：
 * - docx / pptx：按 PDF 页序（页间 `---`）将正文行与 Markdown 表格交给 `generateOfficeDocument`；
 *   pptx 每页对应一组幻灯片（首个短文本行作标题）。
 * - xlsx：每页一个工作表，表格按真实单元格写入，正文行保留为单列行。
 * - 不引入新解析器，不假装版式级还原；扫描件/纯图片无文本层 ⇒ fail-closed 并提示先 OCR。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import * as XLSX from 'xlsx';
import { openPdfTextDocument } from '@openliri/infra/media/pdf/PdfTextLayer';
import type { PdfTextPage } from '@openliri/infra/media/pdf/PdfTextLayer';
import {
  resolveLanguage,
  type LangKey,
} from '@openliri/infra/system/i18n/languageProfiles';
import { generateOfficeDocument } from './DocGenerateTool';
import { isOfficeCLIAvailable } from './officeCliDocument';
import { sanitizeOfficeFileName } from './officeFileNaming';

export type PdfOfficeTarget = 'docx' | 'xlsx' | 'pptx';

export type PdfPageElement =
  | { kind: 'text'; y: number; text: string }
  | { kind: 'table'; y: number; rows: string[][] };

export interface PdfStructuredPage {
  pageNumber: number;
  width: number;
  height: number;
  elements: PdfPageElement[];
}

export interface PdfXlsxSheet {
  name: string;
  rows: string[][];
}

export interface PdfOfficeConversionResult {
  filePath: string;
  fileName: string;
  size: number;
  target: PdfOfficeTarget;
  pageCount: number;
  tableCount: number;
}

export interface ConvertPdfToOfficeOptions {
  outputDir?: string;
  title?: string;
  /** 仅测试/调用方可注入；缺省按本机 officecli 可用性决定 */
  cliAvailable?: boolean;
  language?: LangKey;
}

export const PDF_OFFICE_FIDELITY_NOTE =
  '基于 PDF 文本层重建（正文行/表格/页序），非原始版式逐像素还原；扫描件需先 OCR。';

/** 把一页的正文行与表格按纵向位置（bbox top）还原阅读顺序。 */
export function orderPdfPageElements(
  page: Pick<PdfTextPage, 'blocks' | 'tables'>
): PdfPageElement[] {
  const ordered: Array<PdfPageElement & { order: number }> = [];
  page.blocks.forEach((block, index) => {
    const text = block.text.replace(/\r/g, '').trim();
    if (!text) return;
    ordered.push({
      kind: 'text',
      y: block.bbox[1],
      text,
      order: index,
    });
  });
  page.tables.forEach((table, index) => {
    const rows = normalizeTableRows(table.rows);
    if (rows.length === 0) return;
    ordered.push({
      kind: 'table',
      y: table.bbox[1],
      rows,
      order: 100000 + index,
    });
  });
  ordered.sort((a, b) => a.y - b.y || a.order - b.order);
  return ordered.map(({ kind, y, ...rest }) =>
    kind === 'text'
      ? { kind, y, text: (rest as { text: string }).text }
      : { kind, y, rows: (rest as { rows: string[][] }).rows }
  );
}

function normalizeTableRows(rows: readonly (readonly string[])[]): string[][] {
  const cleaned = rows
    .map((row) =>
      row.map((cell) =>
        String(cell ?? '')
          .replace(/\s+/g, ' ')
          .trim()
      )
    )
    .filter((row) => row.some((cell) => cell.length > 0));
  if (cleaned.length === 0) return [];
  const width = Math.max(...cleaned.map((row) => row.length));
  return cleaned.map((row) =>
    Array.from({ length: width }, (_, index) => row[index] ?? '')
  );
}

function escapeMarkdownTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|');
}

/** 表格行 → 标准 Markdown 表格（含表头与分隔行；docx/pptx 解析器可直接识别）。 */
export function renderTableMarkdown(
  rows: readonly (readonly string[])[]
): string {
  const normalized = normalizeTableRows(rows);
  if (normalized.length === 0) return '';
  const toLine = (row: string[]) =>
    `| ${row.map(escapeMarkdownTableCell).join(' | ')} |`;
  const separator = `| ${normalized[0]!.map(() => '---').join(' | ')} |`;
  return [
    toLine(normalized[0]!),
    separator,
    ...normalized.slice(1).map(toLine),
  ].join('\n');
}

function renderElements(elements: readonly PdfPageElement[]): string {
  const parts: string[] = [];
  for (const element of elements) {
    if (element.kind === 'text') {
      parts.push(element.text);
    } else {
      const table = renderTableMarkdown(element.rows);
      if (table) parts.push(table);
    }
  }
  return parts.join('\n');
}

/** 抽取 PDF 的结构化页（文本层；失败/加密直接抛错）。 */
export async function extractPdfStructuredPages(
  pdfPath: string
): Promise<PdfStructuredPage[]> {
  let handle;
  try {
    handle = await openPdfTextDocument(pdfPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/password|encrypt|密码|加密/i.test(message)) {
      throw new Error(`PDF 已加密，无法转换为 Office 文档：${message}`);
    }
    throw error;
  }
  try {
    const pageNumbers = Array.from(
      { length: handle.totalPages },
      (_, index) => index + 1
    );
    if (pageNumbers.length === 0) return [];
    const pages = await handle.extractPages(pageNumbers);
    return pages.map((page) => ({
      pageNumber: page.pageNumber,
      width: page.width,
      height: page.height,
      elements: orderPdfPageElements(page),
    }));
  } finally {
    await handle.close();
  }
}

/** PDF 页 → 连续 Markdown（多页之间以 `---` 分隔）。 */
export function buildPdfStructuredMarkdown(
  pages: readonly PdfStructuredPage[]
): string {
  return pages
    .map((page) => renderElements(page.elements))
    .filter((content) => content.length > 0)
    .join('\n\n---\n\n');
}

/** PDF 页 → 幻灯片 Markdown：每页一个 `#` 标题 + 正文/表格，页间 `---` 分页。 */
export function buildPdfSlidesMarkdown(
  pages: readonly PdfStructuredPage[]
): string {
  const slides: string[] = [];
  for (const page of pages) {
    if (page.elements.length === 0) continue;
    const titleIndex = page.elements.findIndex(
      (element) =>
        element.kind === 'text' &&
        element.text.length > 0 &&
        element.text.length <= 80
    );
    let title: string;
    let elements: PdfPageElement[];
    if (titleIndex >= 0) {
      const titleElement = page.elements[titleIndex]!;
      title = titleElement.kind === 'text' ? titleElement.text : '';
      elements = page.elements.filter((_, index) => index !== titleIndex);
    } else {
      title = `Page ${page.pageNumber}`;
      elements = [...page.elements];
    }
    const body = renderElements(elements);
    slides.push(`# ${title}\n\n${body}`.trim());
  }
  return slides.join('\n\n---\n\n');
}

/** PDF 页 → 多工作表数据（每页一个工作表；表格保留行列，正文行为单列行）。 */
export function buildPdfXlsxSheets(
  pages: readonly PdfStructuredPage[]
): PdfXlsxSheet[] {
  const sheets: PdfXlsxSheet[] = [];
  for (const page of pages) {
    if (page.elements.length === 0) continue;
    const rows: string[][] = [];
    page.elements.forEach((element, index) => {
      if (element.kind === 'text') {
        rows.push([element.text]);
        return;
      }
      if (rows.length > 0) rows.push([]);
      rows.push(...element.rows.map((row) => [...row]));
      if (index < page.elements.length - 1) rows.push([]);
    });
    sheets.push({ name: `Page${page.pageNumber}`, rows });
  }
  return sheets;
}

/** 执行 PDF → Office 转换并写出产物；无文本层/加密/解析失败均拒绝产出空文件。 */
export async function convertPdfToOffice(
  pdfPath: string,
  target: PdfOfficeTarget,
  options: ConvertPdfToOfficeOptions = {}
): Promise<PdfOfficeConversionResult> {
  const pages = await extractPdfStructuredPages(pdfPath);
  const hasContent = pages.some((page) => page.elements.length > 0);
  if (!hasContent) {
    throw new Error(
      '未能从 PDF 提取到可转换文本（可能是扫描件或纯图片）；请先用 OCR/视觉识别获取文本后再转换为 Office 文档。'
    );
  }
  const title =
    options.title?.trim() || basename(pdfPath, extname(pdfPath)) || 'document';
  const outputDir =
    options.outputDir ??
    (await import('@openliri/infra/environment')).resolveOutputDir();
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const pageCount = pages.length;
  const tableCount = pages.reduce(
    (sum, page) =>
      sum + page.elements.filter((element) => element.kind === 'table').length,
    0
  );

  if (target === 'xlsx') {
    const safeName = sanitizeOfficeFileName(title) || 'document';
    const fileName = `${safeName}.xlsx`;
    const filePath = join(outputDir, fileName);
    const workbook = XLSX.utils.book_new();
    for (const sheet of buildPdfXlsxSheets(pages)) {
      const worksheet = XLSX.utils.aoa_to_sheet(
        sheet.rows.length > 0 ? sheet.rows : [['']]
      );
      XLSX.utils.book_append_sheet(workbook, worksheet, sheet.name);
    }
    const buffer = XLSX.write(workbook, {
      type: 'buffer',
      bookType: 'xlsx',
    }) as Buffer;
    writeFileSync(filePath, buffer);
    return {
      filePath,
      fileName,
      size: buffer.length,
      target,
      pageCount,
      tableCount,
    };
  }

  const markdown =
    target === 'pptx'
      ? buildPdfSlidesMarkdown(pages)
      : buildPdfStructuredMarkdown(pages);
  const cliAvailable = options.cliAvailable ?? (await isOfficeCLIAvailable());
  const language = options.language ?? resolveLanguage(undefined, markdown);
  const { result } = await generateOfficeDocument(
    title,
    markdown,
    target,
    outputDir,
    cliAvailable,
    { language }
  );
  return {
    filePath: result.filePath,
    fileName: result.fileName,
    size: statSync(result.filePath).size,
    target,
    pageCount,
    tableCount,
  };
}
