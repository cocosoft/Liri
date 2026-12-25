/**
 * xlsx 列结构编辑（原生 OOXML，2026-12-25 十批）：
 * - insert_columns：在指定列前插入空白列，平移右侧单元格/列宽/合并/筛选/冻结窗格；
 * - delete_columns：删除指定范围列，右侧单元格左移；同步列宽/合并/筛选/冻结窗格；
 * - 安全 fail-closed：工作表含公式/条件格式/数据验证/表格对象时拒绝（不静默错位引用）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  columnIndexToName,
  columnNameToIndex,
  parseA1Range,
  parseColumnRef,
  parseSheetNameProp,
  type A1Range,
} from './OfficeSheetLayoutEdit';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import {
  checkSheetEditable,
  rangeRef,
  recomputeDimension,
} from './OfficeSheetRowStructureEdit';
import { getXmlAttr, rewriteZipEntries, setXmlAttr } from './ooxmlXml';

export type OfficeSheetColumnStructureOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const MAX_COLUMNS = 16384;
const MAX_COLUMN_COUNT = 1000;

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

interface ColumnOpOptions {
  start: number;
  count: number;
  sheetName?: string;
}

function parseColumnOpProps(
  props: Record<string, unknown>
): { ok: true; options: ColumnOpOptions } | { ok: false; reason: string } {
  const colResult = parseColumnRef(props.column);
  if (!colResult.ok) return colResult;
  const countResult =
    props.count === undefined
      ? { ok: true as const, value: 1 }
      : parseIntegerInRange(props.count, 'count', 1, MAX_COLUMN_COUNT);
  if (!countResult.ok) return countResult;
  if (colResult.index + countResult.value - 1 > MAX_COLUMNS) {
    return {
      ok: false,
      reason: `column + count - 1 超过 Excel 最大列数（${MAX_COLUMNS}）`,
    };
  }
  const sheetProp = parseSheetNameProp(props);
  if (!sheetProp.ok) return sheetProp;
  return {
    ok: true,
    options: {
      start: colResult.index,
      count: countResult.value,
      sheetName: sheetProp.sheetName,
    },
  };
}

type ColTransform = (col: number) => number | null;
type RangeAdjuster = (range: A1Range) => A1Range | null;

function buildInsertAdjuster(start: number, count: number): RangeAdjuster {
  return (range) => ({
    ...range,
    c1: range.c1 >= start ? range.c1 + count : range.c1,
    c2: range.c2 >= start ? range.c2 + count : range.c2,
  });
}

function buildDeleteAdjuster(
  start: number,
  end: number,
  count: number
): RangeAdjuster {
  return (range) => {
    if (range.c2 < start) return range;
    if (range.c1 > end) {
      return { ...range, c1: range.c1 - count, c2: range.c2 - count };
    }
    const newC1 =
      range.c1 < start ? range.c1 : range.c1 > end ? range.c1 - count : start;
    const newC2 =
      range.c2 < start
        ? range.c2
        : range.c2 > end
          ? range.c2 - count
          : start - 1;
    if (newC2 < newC1) return null;
    return { ...range, c1: newC1, c2: newC2 };
  };
}

function transformCellRefCol(
  ref: string,
  transform: ColTransform
): string | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref);
  if (!match) return ref;
  const col = columnNameToIndex(match[1]!);
  const next = transform(col);
  if (next === null || next < 1) return null;
  return `${columnIndexToName(next)}${match[2]}`;
}

function transformCellOpenTagCol(
  openTag: string,
  transform: ColTransform
): { nextTag: string | null; changed: boolean } {
  const ref = getXmlAttr(openTag, 'r');
  if (!ref) return { nextTag: openTag, changed: false };
  const next = transformCellRefCol(ref, transform);
  if (next === null) return { nextTag: null, changed: true };
  if (next === ref.toUpperCase()) {
    return { nextTag: openTag, changed: false };
  }
  return { nextTag: setXmlAttr(openTag, 'r', next), changed: true };
}

function rewriteSheetDataColumns(
  sheetXml: string,
  transform: ColTransform
): string {
  const sheetDataPattern =
    /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/;
  const block = sheetDataPattern.exec(sheetXml);
  if (!block) return sheetXml;
  if (/^<sheetData\b[^>]*\/\s*>$/.test(block[0])) return sheetXml;
  const openTag = /^<sheetData\b[^>]*>/.exec(block[0])![0];
  const closeTag = '</sheetData>';
  const inner = block[0].slice(
    openTag.length,
    block[0].length - closeTag.length
  );
  const rowRe = /<row\b[^>]*\/>|<row\b[^>]*>[\s\S]*?<\/row>/g;
  let out = '';
  let rowCursor = 0;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(inner))) {
    const rowRaw = rowMatch[0];
    out += inner.slice(rowCursor, rowMatch.index);
    rowCursor = rowMatch.index + rowRaw.length;
    const rowOpen = /^<row\b[^>]*>/.exec(rowRaw)?.[0] ?? rowRaw;
    if (/\/\s*>$/.test(rowOpen)) {
      out += rowRaw;
      continue;
    }
    const rowClose = rowRaw.lastIndexOf('</row>');
    if (rowClose < 0) {
      out += rowRaw;
      continue;
    }
    const rowInner = rowRaw.slice(rowOpen.length, rowClose);
    const cellRe = /<c\b[^>]*\/>|<c\b[^>]*>[\s\S]*?<\/c>/g;
    let rowOut = '';
    let cellCursor = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowInner))) {
      const cellRaw = cellMatch[0];
      rowOut += rowInner.slice(cellCursor, cellMatch.index);
      cellCursor = cellMatch.index + cellRaw.length;
      const cellOpen = /^<c\b[^>]*>/.exec(cellRaw)?.[0] ?? cellRaw;
      const { nextTag } = transformCellOpenTagCol(cellOpen, transform);
      if (nextTag === null) continue;
      rowOut += nextTag + cellRaw.slice(cellOpen.length);
    }
    rowOut += rowInner.slice(cellCursor);
    out += rowOpen + rowOut + '</row>';
  }
  out += inner.slice(rowCursor);
  const rebuilt = openTag + out + closeTag;
  return (
    sheetXml.slice(0, block.index) +
    rebuilt +
    sheetXml.slice(block.index + block[0].length)
  );
}

function updateColsDefinitions(
  sheetXml: string,
  adjust: (min: number, max: number) => { min: number; max: number } | null
): string {
  const colsPattern = /<cols\b[^>]*\/>|<cols\b[^>]*>[\s\S]*?<\/cols>/;
  const block = colsPattern.exec(sheetXml);
  if (!block) return sheetXml;
  if (/^<cols\b[^>]*\/\s*>$/.test(block[0])) return sheetXml;
  const open = /^<cols\b[^>]*>/.exec(block[0])![0];
  const closeIndex = block[0].lastIndexOf('</cols>');
  if (closeIndex < 0) return sheetXml;
  const inner = block[0].slice(open.length, closeIndex);
  const colRe = /<col\b[^>]*\/>/g;
  const updated: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = colRe.exec(inner))) {
    const tag = match[0];
    const min = Number(getXmlAttr(tag, 'min'));
    const max = Number(getXmlAttr(tag, 'max'));
    if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
      continue;
    }
    const adjusted = adjust(min, max);
    if (!adjusted) continue;
    let nextTag = setXmlAttr(tag, 'min', String(adjusted.min));
    nextTag = setXmlAttr(nextTag, 'max', String(adjusted.max));
    updated.push(nextTag);
  }
  const replacement =
    updated.length > 0 ? `${open}${updated.join('')}</cols>` : '';
  return (
    sheetXml.slice(0, block.index) +
    replacement +
    sheetXml.slice(block.index + block[0].length)
  );
}

function adjustColDefRange(
  min: number,
  max: number,
  adjust: RangeAdjuster
): { min: number; max: number } | null {
  const parsed = parseA1Range(
    `${columnIndexToName(min)}1:${columnIndexToName(max)}1`
  );
  if (!parsed.ok) return null;
  const adjusted = adjust(parsed.range);
  if (!adjusted) return null;
  return { min: adjusted.c1, max: adjusted.c2 };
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
  const updatedOpen = setXmlAttr(
    open,
    'ref',
    rangeRef(adjusted.r1, adjusted.c1, adjusted.r2, adjusted.c2)
  );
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
  transform: ColTransform,
  deletedStart?: number
): string {
  return sheetXml.replace(/<pane\b[^>]*\/?>/g, (openTag) => {
    const topLeft = getXmlAttr(openTag, 'topLeftCell');
    if (!topLeft) return openTag;
    const match = /^([A-Za-z]+)(\d+)$/.exec(topLeft);
    if (!match) return openTag;
    const col = columnNameToIndex(match[1]!);
    let next = transform(col);
    if (next === null) next = deletedStart ?? 1;
    if (next < 1) next = 1;
    if (next === col) return openTag;
    return setXmlAttr(
      openTag,
      'topLeftCell',
      `${columnIndexToName(next)}${match[2]}`
    );
  });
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

export function insertXlsxColumns(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetColumnStructureOutcome {
  try {
    const parsed = parseColumnOpProps(props);
    if (!parsed.ok) return parsed;
    const { start, count, sheetName } = parsed.options;
    const resolved = resolveSheet(buffer, sheetName);
    if (!resolved.ok) return resolved;
    const editable = checkSheetEditable(
      resolved.sheetXml,
      resolved.sheetName,
      '列插入/删除'
    );
    if (!editable.ok) return editable;
    const transform: ColTransform = (col) => (col >= start ? col + count : col);
    const adjust = buildInsertAdjuster(start, count);
    let nextXml = rewriteSheetDataColumns(resolved.sheetXml, transform);
    nextXml = updateColsDefinitions(nextXml, (min, max) =>
      adjustColDefRange(min, max, adjust)
    );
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
      summary: `工作表「${resolved.sheetName}」已在第 ${start} 列（${columnIndexToName(start)}）前插入 ${count} 列（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `插入列失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function deleteXlsxColumns(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetColumnStructureOutcome {
  try {
    const parsed = parseColumnOpProps(props);
    if (!parsed.ok) return parsed;
    const { start, count, sheetName } = parsed.options;
    const end = start + count - 1;
    const resolved = resolveSheet(buffer, sheetName);
    if (!resolved.ok) return resolved;
    const editable = checkSheetEditable(
      resolved.sheetXml,
      resolved.sheetName,
      '列插入/删除'
    );
    if (!editable.ok) return editable;
    const transform: ColTransform = (col) => {
      if (col >= start && col <= end) return null;
      return col > end ? col - count : col;
    };
    const adjust = buildDeleteAdjuster(start, end, count);
    let nextXml = rewriteSheetDataColumns(resolved.sheetXml, transform);
    nextXml = updateColsDefinitions(nextXml, (min, max) =>
      adjustColDefRange(min, max, adjust)
    );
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
      summary: `工作表「${resolved.sheetName}」已删除第 ${start} 列（${columnIndexToName(start)}）起的 ${count} 列（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `删除列失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
