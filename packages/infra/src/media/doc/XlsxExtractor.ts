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
 * XLSX/XLS 文本抽取器（SheetJS xlsx，纯 JS、Bun 兼容）
 *
 * 2026-12-13 自 `@openliri/knowledge` 下沉到 infra（方案 D-2）。
 *
 * 逐 sheet 转文本：首行为表头标注，其后逐行把各单元格拼为一行
 * `表头: 值`（sheet 行间以空行分隔）。行级定位通过每个 sheet 的
 * 起始行区间近似表达（精确到 sheet，不做单元格偏移）。
 *
 * 2026-12-18（T-02 / D-1）：额外产出 `markdown`（每个 sheet 一张 Markdown 表格），
 * `file_read(.xlsx)` 不再依赖 tool-office 的旧 `XlsxConverter`。
 */
import { readFile } from 'fs/promises';
import * as XLSX from 'xlsx';
import type { ExtractedDocument, DocumentExtractor } from './types';

interface SheetCell {
  t?: string;
  v?: unknown;
  w?: string;
  f?: string;
  z?: string | number;
}

function hasCachedValue(cell: SheetCell): boolean {
  return cell.v !== undefined && cell.v !== null && cell.v !== '';
}

function cellHasContent(cell: SheetCell | undefined): boolean {
  if (!cell) return false;
  if (typeof cell.f === 'string' && cell.f.length > 0) return true;
  return hasCachedValue(cell) && cell.t !== 'z';
}

/** 单元格展示值（数字保留显示格式/原始值，日期保留完整时间与时区标记）。 */
function formatPlainCell(cell: SheetCell | undefined): string {
  if (!cell || cell.t === 'z' || !hasCachedValue(cell)) return '';
  if (cell.t === 'b') return cell.v ? 'TRUE' : 'FALSE';
  if (cell.t === 'e') {
    return String(cell.w ?? cell.v ?? '#ERROR');
  }
  if (cell.t === 'd' || cell.v instanceof Date) {
    const date = cell.v instanceof Date ? cell.v : new Date(String(cell.v));
    if (Number.isNaN(date.getTime())) return String(cell.v);
    const iso = date.toISOString();
    const shown =
      cell.w && cell.w.trim() && cell.w !== iso && cell.w !== iso.slice(0, 10)
        ? `（显示: ${cell.w}）`
        : '';
    return `${iso}${shown}`;
  }
  if (cell.t === 'n') {
    const raw = typeof cell.v === 'number' ? cell.v : Number(cell.v as string);
    if (!Number.isFinite(raw)) return String(cell.v);
    const display = cell.w && cell.w.trim() ? cell.w : String(raw);
    const customFormat =
      typeof cell.z === 'string' && cell.z !== '' && cell.z !== 'General';
    if (customFormat && display !== String(raw)) {
      return `${display}（原始值: ${raw}）`;
    }
    return display;
  }
  if (typeof cell.v === 'string') return cell.v;
  return cell.w && String(cell.w).trim() ? String(cell.w) : String(cell.v);
}

/** 单元格完整展示：公式保留公式文本并标注缓存值/未缓存。 */
function formatCell(cell: SheetCell | undefined): string {
  if (!cell) return '';
  if (typeof cell.f === 'string' && cell.f.length > 0) {
    const formula = cell.f.replace(/^=/, '');
    const cached = hasCachedValue(cell) ? formatPlainCell(cell) : '';
    return cached !== ''
      ? `=${formula}（缓存值: ${cached}）`
      : `=${formula}（未缓存）`;
  }
  return formatPlainCell(cell);
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

interface XlsxExtraction {
  text: string;
  markdown: string;
  locators: ExtractedDocument['locators'];
}

function extractWorkbook(buf: Buffer): XlsxExtraction {
  // cellNF/cellDates：保留显示格式与日期对象（时间不丢、可带时区标记）
  const wb = XLSX.read(buf, {
    type: 'buffer',
    cellDates: true,
    cellNF: true,
  });

  const parts: string[] = [];
  const markdownParts: string[] = [];
  const locators: ExtractedDocument['locators'] = [];
  let lineAcc = 1;
  const sheetCount = wb.SheetNames.length;

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName] as
      | Record<string, SheetCell | undefined>
      | undefined;
    if (!ws) continue;

    const sheetTitle = `## 工作表：${sheetName}`;
    const ref = (ws as { '!ref'?: string })['!ref'];
    const range = ref ? XLSX.utils.decode_range(ref) : null;

    // 收集所有有内容的行/单元格，记录全表最大列（解决短表头/空表头丢列）
    const rowMap = new Map<number, Map<number, SheetCell>>();
    let minCol = Number.POSITIVE_INFINITY;
    let maxCol = -1;
    if (range) {
      for (let r = range.s.r; r <= range.e.r; r++) {
        for (let c = range.s.c; c <= range.e.c; c++) {
          const addr = XLSX.utils.encode_cell({ r, c });
          const cell = ws[addr];
          if (!cellHasContent(cell)) continue;
          const rowCells = rowMap.get(r) ?? new Map<number, SheetCell>();
          rowCells.set(c, cell!);
          rowMap.set(r, rowCells);
          minCol = Math.min(minCol, c);
          maxCol = Math.max(maxCol, c);
        }
      }
    }

    const contentRows = Array.from(rowMap.keys()).sort((a, b) => a - b);
    const colIndices = contentRows.length
      ? Array.from({ length: maxCol - minCol + 1 }, (_, i) => minCol + i)
      : [];

    let headerLabels: string[] = [];
    const dataRows: string[][] = [];
    if (contentRows.length > 0) {
      const headerRowIdx = contentRows[0]!;
      const headerCells = rowMap.get(headerRowIdx)!;
      headerLabels = colIndices.map((c, i) => {
        const label = formatCell(headerCells.get(c));
        return label || `列${i + 1}`;
      });
      for (let i = 1; i < contentRows.length; i++) {
        const rowCells = rowMap.get(contentRows[i]!);
        dataRows.push(
          colIndices.map((c) =>
            formatCell(rowCells ? rowCells.get(c) : undefined)
          )
        );
      }
    }

    const sheetHeaderLines = [sheetTitle];
    if (headerLabels.length > 0) {
      sheetHeaderLines.push(`表头: ${headerLabels.join(' | ')}`);
    }
    const rowStartLine = lineAcc + sheetHeaderLines.length;
    const sheetText: string[] = [...sheetHeaderLines];
    for (const values of dataRows) {
      const cells = values.map(
        (value, i) => `${headerLabels[i] || `列${i + 1}`}: ${value}`
      );
      sheetText.push(cells.join('，'));
    }
    const textBlock = sheetText.join('\n');
    parts.push(textBlock);

    const mdRows: string[] = [];
    if (headerLabels.length > 0) {
      mdRows.push(`| ${headerLabels.map(escapeMdCell).join(' | ')} |`);
      mdRows.push(`| ${headerLabels.map(() => '---').join(' | ')} |`);
      for (const values of dataRows) {
        mdRows.push(`| ${values.map(escapeMdCell).join(' | ')} |`);
      }
    }
    markdownParts.push(
      `## ${sheetName}${mdRows.length > 0 ? `\n\n${mdRows.join('\n')}` : ''}`
    );

    const blockLineCount = textBlock.split('\n').length;
    locators.push({
      lineStart: rowStartLine,
      lineEnd: rowStartLine + Math.max(dataRows.length - 1, 0),
      tableId: sheetName,
    });
    lineAcc += blockLineCount + (sheetCount > 1 ? 2 : 0);
  }

  const text = parts.join('\n\n');
  const markdown = markdownParts.join('\n\n');
  return { text, markdown, locators };
}

/** buffer 级统一 markdown 抽取（供旧 Xlsx/XlsConverter 收敛复用，避免双轨漂移）。 */
export function extractXlsxMarkdown(buffer: Buffer): string {
  return extractWorkbook(buffer).markdown;
}

export class XlsxExtractor implements DocumentExtractor {
  readonly extensions = ['.xlsx', '.xls'];

  async extract(path: string): Promise<ExtractedDocument> {
    const data = extractWorkbook(await readFile(path));
    return {
      path,
      ext: path.toLowerCase().endsWith('.xls') ? '.xls' : '.xlsx',
      text: data.text,
      markdown: data.markdown,
      meta: { charCount: data.text.length },
      locators: data.locators,
    };
  }
}
