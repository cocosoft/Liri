/**
 * xlsx 行结构编辑（原生 OOXML，2026-12-25 九批）：
 * - insert_rows：在指定行前插入空白行，平移下方行/单元格/合并/筛选/冻结窗格；
 * - delete_rows：删除指定范围行，上方不动、下方上移；同步合并/筛选/冻结窗格；
 * - 安全 fail-closed：工作表含公式/条件格式/数据验证/表格对象时拒绝（不静默错位引用）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  columnIndexToName,
  parseA1Range,
  parseSheetNameProp,
  type A1Range,
} from './OfficeSheetLayoutEdit';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { getXmlAttr, rewriteZipEntries, setXmlAttr } from './ooxmlXml';

export type OfficeSheetRowStructureOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const MAX_ROWS = 1048576;
const MAX_ROW_COUNT = 1000;

function parseIntegerInRange(
  raw: unknown,
  key: string,
  min: number,
  max: number
): { ok: true; value: number } | { ok: false; reason: string } {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, reason: `${key} 必须是 ${min}–${max} 的整数` };
  }
  return { ok: true, value: num };
}

interface RowOpOptions {
  start: number;
  count: number;
  sheetName?: string;
}

function parseRowOpProps(
  props: Record<string, unknown>
): { ok: true; options: RowOpOptions } | { ok: false; reason: string } {
  const rowResult = parseIntegerInRange(props.row, 'row', 1, MAX_ROWS);
  if (!rowResult.ok) return rowResult;
  const countResult =
    props.count === undefined
      ? { ok: true as const, value: 1 }
      : parseIntegerInRange(props.count, 'count', 1, MAX_ROW_COUNT);
  if (!countResult.ok) return countResult;
  if (rowResult.value + countResult.value - 1 > MAX_ROWS) {
    return {
      ok: false,
      reason: `row + count - 1 超过 Excel 最大行数（${MAX_ROWS}）`,
    };
  }
  const sheetProp = parseSheetNameProp(props);
  if (!sheetProp.ok) return sheetProp;
  return {
    ok: true,
    options: {
      start: rowResult.value,
      count: countResult.value,
      sheetName: sheetProp.sheetName,
    },
  };
}

export function rangeRef(
  r1: number,
  c1: number,
  r2: number,
  c2: number
): string {
  const start = `${columnIndexToName(c1)}${r1}`;
  const end = `${columnIndexToName(c2)}${r2}`;
  return c1 === c2 && r1 === r2 ? start : `${start}:${end}`;
}

type RangeAdjuster = (range: A1Range) => A1Range | null;

function buildInsertAdjuster(start: number, count: number): RangeAdjuster {
  return (range) => {
    const r1 = range.r1 >= start ? range.r1 + count : range.r1;
    const r2 = range.r2 >= start ? range.r2 + count : range.r2;
    return { ...range, r1, r2 };
  };
}

function buildDeleteAdjuster(
  start: number,
  end: number,
  count: number
): RangeAdjuster {
  return (range) => {
    if (range.r2 < start) return range;
    if (range.r1 > end) {
      return { ...range, r1: range.r1 - count, r2: range.r2 - count };
    }
    const newR1 =
      range.r1 < start ? range.r1 : range.r1 > end ? range.r1 - count : start;
    const newR2 =
      range.r2 < start
        ? range.r2
        : range.r2 > end
          ? range.r2 - count
          : start - 1;
    if (newR2 < newR1) return null;
    return { ...range, r1: newR1, r2: newR2 };
  };
}

function transformRowRef(
  ref: string,
  transform: (row: number) => number | null
): string | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref);
  if (!match) return ref;
  const row = Number(match[2]);
  const next = transform(row);
  if (next === null || next < 1) return null;
  return `${match[1]!.toUpperCase()}${next}`;
}

function updateCellTagsInRow(
  rowInner: string,
  transform: (row: number) => number | null
): string {
  return rowInner.replace(/<c\b[^>]*>/g, (openTag) => {
    const ref = getXmlAttr(openTag, 'r');
    if (!ref) return openTag;
    const next = transformRowRef(ref, transform);
    if (next === null || next === ref.toUpperCase()) return openTag;
    return setXmlAttr(openTag, 'r', next);
  });
}

function rewriteSheetDataRows(
  sheetXml: string,
  transform: (row: number) => number | null
): string {
  const sheetDataPattern =
    /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/;
  const block = sheetDataPattern.exec(sheetXml);
  if (!block) return sheetXml;
  let openTag: string;
  let inner: string;
  const closeTag = '</sheetData>';
  if (/^<sheetData\b[^>]*\/\s*>$/.test(block[0])) {
    return sheetXml;
  }
  openTag = /^<sheetData\b[^>]*>/.exec(block[0])![0];
  inner = block[0].slice(openTag.length, block[0].length - closeTag.length);
  const rowRe = /<row\b[^>]*\/>|<row\b[^>]*>[\s\S]*?<\/row>/g;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(inner))) {
    const raw = match[0];
    out += inner.slice(cursor, match.index);
    cursor = match.index + raw.length;
    const rowOpen = /^<row\b[^>]*>/.exec(raw)?.[0] ?? raw;
    const oldRow = Number(getXmlAttr(rowOpen, 'r'));
    if (!Number.isInteger(oldRow) || oldRow < 1) {
      out += raw;
      continue;
    }
    const newRow = transform(oldRow);
    if (newRow === null) continue;
    if (/\/\s*>$/.test(rowOpen)) {
      out += newRow === oldRow ? raw : setXmlAttr(rowOpen, 'r', String(newRow));
      continue;
    }
    const closeIndex = raw.lastIndexOf('</row>');
    if (closeIndex < 0) {
      out += raw;
      continue;
    }
    const rowInner = raw.slice(rowOpen.length, closeIndex);
    const updatedInner = updateCellTagsInRow(rowInner, transform);
    const updatedOpen =
      newRow === oldRow ? rowOpen : setXmlAttr(rowOpen, 'r', String(newRow));
    out += updatedOpen + updatedInner + '</row>';
  }
  out += inner.slice(cursor);
  const rebuilt = openTag + out + closeTag;
  return (
    sheetXml.slice(0, block.index) +
    rebuilt +
    sheetXml.slice(block.index + block[0].length)
  );
}

function updateMergeCells(sheetXml: string, adjust: RangeAdjuster): string {
  const blockPat =
    /<mergeCells\b[^>]*\/>|<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/;
  const block = blockPat.exec(sheetXml);
  if (!block) return sheetXml;
  if (/^<mergeCells\b[^>]*\/\s*>$/.test(block[0])) return sheetXml;
  const open = /^<mergeCells\b[^>]*>/.exec(block[0])![0];
  const closeIndex = block[0].lastIndexOf('</mergeCells>');
  const inner = block[0].slice(open.length, closeIndex);
  const refs: string[] = [];
  const tagRe = /<mergeCell\b[^>]*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(inner))) {
    const ref = getXmlAttr(match[0], 'ref');
    if (!ref) continue;
    const parsed = parseA1Range(ref);
    if (!parsed.ok) continue;
    const adjusted = adjust(parsed.range);
    if (!adjusted) continue;
    if (adjusted.r1 === adjusted.r2 && adjusted.c1 === adjusted.c2) continue;
    refs.push(rangeRef(adjusted.r1, adjusted.c1, adjusted.r2, adjusted.c2));
  }
  const replacement =
    refs.length > 0
      ? `<mergeCells count="${refs.length}">${refs
          .map((ref) => `<mergeCell ref="${ref}"/>`)
          .join('')}</mergeCells>`
      : '';
  return (
    sheetXml.slice(0, block.index) +
    replacement +
    sheetXml.slice(block.index + block[0].length)
  );
}

function updateAutoFilter(sheetXml: string, adjust: RangeAdjuster): string {
  const blockPat =
    /<autoFilter\b[^>]*\/>|<autoFilter\b[^>]*>[\s\S]*?<\/autoFilter>/;
  const block = blockPat.exec(sheetXml);
  if (!block) return sheetXml;
  const open = /^<autoFilter\b[^>]*>/.exec(block[0])![0];
  const selfClosing = open.length === block[0].length;
  const closeIndex = selfClosing ? -1 : block[0].lastIndexOf('</autoFilter>');
  if (!selfClosing && closeIndex < 0) return sheetXml;
  const inner = selfClosing ? '' : block[0].slice(open.length, closeIndex);
  const ref = getXmlAttr(open, 'ref');
  if (!ref) return sheetXml;
  const parsed = parseA1Range(ref);
  if (!parsed.ok) return sheetXml;
  const adjusted = adjust(parsed.range);
  if (!adjusted) {
    return (
      sheetXml.slice(0, block.index) +
      sheetXml.slice(block.index + block[0].length)
    );
  }
  const newRef = rangeRef(adjusted.r1, adjusted.c1, adjusted.r2, adjusted.c2);
  const updatedOpen = setXmlAttr(open, 'ref', newRef);
  const replacement = selfClosing
    ? updatedOpen
    : updatedOpen + inner + '</autoFilter>';
  return (
    sheetXml.slice(0, block.index) +
    replacement +
    sheetXml.slice(block.index + block[0].length)
  );
}

function updatePaneTopLeftCell(
  sheetXml: string,
  transform: (row: number) => number | null,
  deletedStart?: number
): string {
  return sheetXml.replace(/<pane\b[^>]*\/?>/g, (openTag) => {
    const topLeft = getXmlAttr(openTag, 'topLeftCell');
    if (!topLeft) return openTag;
    const match = /^([A-Za-z]+)(\d+)$/.exec(topLeft);
    if (!match) return openTag;
    const row = Number(match[2]);
    let next: number | null = transform(row);
    if (next === null) next = deletedStart ?? 1;
    if (next < 1) next = 1;
    if (next === row) return openTag;
    return setXmlAttr(
      openTag,
      'topLeftCell',
      `${match[1]!.toUpperCase()}${next}`
    );
  });
}

export function recomputeDimension(sheetXml: string): string {
  const block = /<dimension\b[^>]*\/>/.exec(sheetXml);
  if (!block) return sheetXml;
  let minRow = Infinity;
  let maxRow = 0;
  let minCol = Infinity;
  let maxCol = 0;
  const cellRe = /<c\b[^>]*\br="([A-Za-z]+)(\d+)"/g;
  let match: RegExpExecArray | null;
  while ((match = cellRe.exec(sheetXml))) {
    const parsed = parseA1Range(`${match[1]}${match[2]}`);
    if (!parsed.ok) continue;
    minRow = Math.min(minRow, parsed.range.r1);
    maxRow = Math.max(maxRow, parsed.range.r2);
    minCol = Math.min(minCol, parsed.range.c1);
    maxCol = Math.max(maxCol, parsed.range.c2);
  }
  if (maxRow === 0) {
    return (
      sheetXml.slice(0, block.index) +
      sheetXml.slice(block.index + block[0].length)
    );
  }
  const newRef = rangeRef(minRow, minCol, maxRow, maxCol);
  const openTag = /^<dimension\b[^>]*>/.exec(block[0])?.[0] ?? block[0];
  const updated = setXmlAttr(openTag, 'ref', newRef);
  return (
    sheetXml.slice(0, block.index) +
    updated +
    sheetXml.slice(block.index + block[0].length)
  );
}

export function checkSheetEditable(
  sheetXml: string,
  sheetName: string,
  operation = '行插入/删除'
): { ok: true } | { ok: false; reason: string } {
  if (/<f\b/.test(sheetXml)) {
    return {
      ok: false,
      reason: `工作表「${sheetName}」包含公式；原生${operation}暂不更新公式引用，已拒绝执行`,
    };
  }
  if (/<conditionalFormatting\b/.test(sheetXml)) {
    return {
      ok: false,
      reason: `工作表「${sheetName}」包含条件格式；原生${operation}暂不更新条件格式范围，已拒绝执行`,
    };
  }
  if (/<dataValidations\b/.test(sheetXml)) {
    return {
      ok: false,
      reason: `工作表「${sheetName}」包含数据验证；原生${operation}暂不更新验证范围，已拒绝执行`,
    };
  }
  if (/<tableParts\b/.test(sheetXml)) {
    return {
      ok: false,
      reason: `工作表「${sheetName}」包含表格对象；原生${operation}暂不更新表格范围，已拒绝执行`,
    };
  }
  return { ok: true };
}

function resolveSheet(
  buffer: Buffer,
  sheetName?: string
):
  | { ok: true; partPath: string; sheetName: string; sheetXml: string }
  | { ok: false; reason: string } {
  const zip = ZipArchive.open(buffer);
  const resolved = resolveXlsxWorksheetPath(zip, sheetName);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    partPath: resolved.partPath,
    sheetName: resolved.sheetName,
    sheetXml: zip.readText(resolved.partPath),
  };
}

export function insertXlsxRows(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetRowStructureOutcome {
  try {
    const parsed = parseRowOpProps(props);
    if (!parsed.ok) return parsed;
    const { start, count, sheetName } = parsed.options;
    const resolved = resolveSheet(buffer, sheetName);
    if (!resolved.ok) return resolved;
    const editable = checkSheetEditable(resolved.sheetXml, resolved.sheetName);
    if (!editable.ok) return editable;
    const transform = (row: number): number | null =>
      row >= start ? row + count : row;
    const adjust = buildInsertAdjuster(start, count);
    let nextXml = rewriteSheetDataRows(resolved.sheetXml, transform);
    nextXml = updateMergeCells(nextXml, adjust);
    nextXml = updateAutoFilter(nextXml, adjust);
    nextXml = updatePaneTopLeftCell(nextXml, transform);
    nextXml = recomputeDimension(nextXml);
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已在第 ${start} 行前插入 ${count} 行（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `插入行失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function deleteXlsxRows(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetRowStructureOutcome {
  try {
    const parsed = parseRowOpProps(props);
    if (!parsed.ok) return parsed;
    const { start, count, sheetName } = parsed.options;
    const end = start + count - 1;
    const resolved = resolveSheet(buffer, sheetName);
    if (!resolved.ok) return resolved;
    const editable = checkSheetEditable(resolved.sheetXml, resolved.sheetName);
    if (!editable.ok) return editable;
    const transform = (row: number): number | null => {
      if (row >= start && row <= end) return null;
      return row > end ? row - count : row;
    };
    const adjust = buildDeleteAdjuster(start, end, count);
    let nextXml = rewriteSheetDataRows(resolved.sheetXml, transform);
    nextXml = updateMergeCells(nextXml, adjust);
    nextXml = updateAutoFilter(nextXml, adjust);
    nextXml = updatePaneTopLeftCell(nextXml, transform, start);
    nextXml = recomputeDimension(nextXml);
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已删除第 ${start} 行起的 ${count} 行（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `删除行失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
