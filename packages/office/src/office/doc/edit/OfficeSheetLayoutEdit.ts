/**
 * xlsx 工作表视图/布局编辑（原生 OOXML，2026-12-25 三批）：
 * - freeze_panes：设置冻结行/列
 * - column_width：设置单列列宽（保留/拆分既有列范围）
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import {
  getXmlAttr,
  removeXmlAttr,
  rewriteZipEntries,
  setXmlAttr,
} from './ooxmlXml';

export type OfficeSheetLayoutOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

function parseNonNegativeInteger(
  raw: unknown,
  key: string
): { ok: true; value: number } | { ok: false; reason: string } {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(num) || num < 0) {
    return { ok: false, reason: `${key} 必须是非负整数` };
  }
  return { ok: true, value: num };
}

export function columnNameToIndex(letters: string): number {
  let index = 0;
  for (const ch of letters.toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index;
}

export function columnIndexToName(index: number): string {
  let n = index;
  let name = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name || 'A';
}

export function parseColumnRef(
  raw: unknown
): { ok: true; index: number; letter: string } | { ok: false; reason: string } {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > 16384) {
      return { ok: false, reason: 'column 数字必须在 1–16384 之间' };
    }
    return { ok: true, index: raw, letter: columnIndexToName(raw) };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[A-Za-z]{1,3}$/.test(trimmed)) {
      const index = columnNameToIndex(trimmed);
      if (index >= 1 && index <= 16384) {
        return {
          ok: true,
          index,
          letter: columnIndexToName(index),
        };
      }
    }
    return {
      ok: false,
      reason: `column 非法：${raw}（需 A–XFD 或 1–16384）`,
    };
  }
  return { ok: false, reason: 'column 必须是列字母或 1-based 数字' };
}

export function parseSheetNameProp(
  props: Record<string, unknown>
): { ok: true; sheetName?: string } | { ok: false; reason: string } {
  if (props.sheet === undefined) return { ok: true };
  if (typeof props.sheet !== 'string' || props.sheet.trim() === '') {
    return { ok: false, reason: 'sheet 必须是非空字符串' };
  }
  return { ok: true, sheetName: props.sheet.trim() };
}

export function setXlsxFreezePanes(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const rowResult =
      props.row === undefined
        ? { ok: true as const, value: 0 }
        : parseNonNegativeInteger(props.row, 'row');
    if (!rowResult.ok) return rowResult;
    const colResult =
      props.column === undefined
        ? { ok: true as const, value: 0 }
        : parseNonNegativeInteger(props.column, 'column');
    if (!colResult.ok) return colResult;
    const row = rowResult.value;
    const column = colResult.value;
    if (row === 0 && column === 0) {
      return {
        ok: false,
        reason: 'freeze_panes 需要 row 或 column 至少一个大于 0',
      };
    }
    if (row > 1048576) {
      return { ok: false, reason: 'row 超过 Excel 最大行数（1048576）' };
    }
    if (column > 16384) {
      return { ok: false, reason: 'column 超过 Excel 最大列数（16384）' };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const topLeftCell = `${columnIndexToName(column + 1)}${row + 1}`;
    const activePane =
      row > 0 && column > 0
        ? 'bottomRight'
        : row > 0
          ? 'bottomLeft'
          : 'topRight';
    const paneAttrs: string[] = [];
    if (column > 0) paneAttrs.push(`xSplit="${column}"`);
    if (row > 0) paneAttrs.push(`ySplit="${row}"`);
    paneAttrs.push(
      `topLeftCell="${topLeftCell}"`,
      `activePane="${activePane}"`,
      'state="frozen"'
    );
    const paneXml = `<pane ${paneAttrs.join(' ')}/>`;
    const sheetViewsPattern =
      /<sheetViews\b[^>]*\/>|<sheetViews\b[^>]*>[\s\S]*?<\/sheetViews>/;
    const existingViews = sheetViewsPattern.exec(sheetXml);
    let nextXml: string;
    if (existingViews) {
      const viewsFull = existingViews[0];
      if (/^<sheetViews\b[^>]*\/\s*>$/.test(viewsFull)) {
        const rebuilt = `<sheetViews><sheetView workbookViewId="0">${paneXml}</sheetView></sheetViews>`;
        nextXml =
          sheetXml.slice(0, existingViews.index) +
          rebuilt +
          sheetXml.slice(existingViews.index + viewsFull.length);
      } else {
        let viewsInner = viewsFull
          .replace(/^<sheetViews\b[^>]*>/, '')
          .replace(/<\/sheetViews>\s*$/, '');
        const sheetViewMatch = /<sheetView\b[^>]*>/.exec(viewsInner);
        if (sheetViewMatch) {
          let sheetViewInnerStart =
            sheetViewMatch.index + sheetViewMatch[0].length;
          // 移除已有 pane（可能为自闭合或成对）
          const before = viewsInner.slice(0, sheetViewInnerStart);
          const after = viewsInner.slice(sheetViewInnerStart);
          const afterWithoutPane = after.replace(
            /<pane\b[^>]*\/>|<pane\b[^>]*>[\s\S]*?<\/pane>/,
            ''
          );
          const newViewsInner = before + paneXml + afterWithoutPane;
          nextXml =
            sheetXml.slice(0, existingViews.index) +
            `<sheetViews${/^<sheetViews\b([^>]*)>/.exec(viewsFull)?.[1] ?? ''}>${newViewsInner}</sheetViews>` +
            sheetXml.slice(existingViews.index + viewsFull.length);
        } else {
          const openTag =
            /^<sheetViews\b[^>]*>/.exec(viewsFull)?.[0] ?? '<sheetViews>';
          const rebuilt = `${openTag}<sheetView workbookViewId="0">${paneXml}</sheetView></sheetViews>`;
          nextXml =
            sheetXml.slice(0, existingViews.index) +
            rebuilt +
            sheetXml.slice(existingViews.index + viewsFull.length);
        }
      }
    } else {
      const sheetViewsXml = `<sheetViews><sheetView workbookViewId="0">${paneXml}</sheetView></sheetViews>`;
      const sheetDataOpen = /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>/.exec(
        sheetXml
      );
      if (!sheetDataOpen) {
        return { ok: false, reason: 'xlsx 工作表缺少 sheetData 节点' };
      }
      nextXml =
        sheetXml.slice(0, sheetDataOpen.index) +
        sheetViewsXml +
        sheetXml.slice(sheetDataOpen.index);
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    const frozen: string[] = [];
    if (row > 0) frozen.push(`前 ${row} 行`);
    if (column > 0) frozen.push(`前 ${column} 列`);
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已冻结${frozen.join('、')}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `冻结窗格失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function setXlsxColumnWidth(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const colResult = parseColumnRef(props.column);
    if (!colResult.ok) return colResult;
    const widthRaw = props.width;
    const width =
      typeof widthRaw === 'number'
        ? widthRaw
        : typeof widthRaw === 'string' && widthRaw.trim() !== ''
          ? Number(widthRaw.trim())
          : NaN;
    if (!Number.isFinite(width) || width <= 0 || width > 255) {
      return { ok: false, reason: 'width 必须是 (0, 255] 的数值' };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const targetCol = colResult.index;
    const newColTag = `<col min="${targetCol}" max="${targetCol}" width="${width}" customWidth="1"/>`;
    const colsPattern = /<cols\b[^>]*\/>|<cols\b[^>]*>[\s\S]*?<\/cols>/;
    const existingCols = colsPattern.exec(sheetXml);
    const entries: Array<{ min: number; xml: string }> = [];
    if (existingCols && !/^<cols\b[^>]*\/\s*>$/.test(existingCols[0])) {
      const colsInner = existingCols[0]
        .replace(/^<cols\b[^>]*>/, '')
        .replace(/<\/cols>\s*$/, '');
      const colRe = /<col\b[^>]*\/>/g;
      let match: RegExpExecArray | null;
      while ((match = colRe.exec(colsInner))) {
        const tag = match[0];
        const min = Number(getXmlAttr(tag, 'min'));
        const max = Number(getXmlAttr(tag, 'max'));
        if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
          continue;
        }
        if (targetCol < min || targetCol > max) {
          entries.push({ min, xml: tag });
          continue;
        }
        if (min < targetCol) {
          let left = setXmlAttr(tag, 'max', String(targetCol - 1));
          left = setXmlAttr(left, 'min', String(min));
          entries.push({ min, xml: left });
        }
        if (max > targetCol) {
          let right = setXmlAttr(tag, 'min', String(targetCol + 1));
          right = setXmlAttr(right, 'max', String(max));
          entries.push({ min: targetCol + 1, xml: right });
        }
      }
    }
    entries.push({ min: targetCol, xml: newColTag });
    entries.sort((a, b) => a.min - b.min);
    const newColsXml = `<cols>${entries.map((entry) => entry.xml).join('')}</cols>`;
    let nextXml: string;
    if (existingCols) {
      nextXml =
        sheetXml.slice(0, existingCols.index) +
        newColsXml +
        sheetXml.slice(existingCols.index + existingCols[0].length);
    } else {
      const sheetDataOpen = /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>/.exec(
        sheetXml
      );
      if (!sheetDataOpen) {
        return { ok: false, reason: 'xlsx 工作表缺少 sheetData 节点' };
      }
      nextXml =
        sheetXml.slice(0, sheetDataOpen.index) +
        newColsXml +
        sheetXml.slice(sheetDataOpen.index);
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」列 ${colResult.letter} 宽度已设为 ${width}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置列宽失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── 合并单元格 / 自动筛选 ────────────────────────────────────

export interface A1Range {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
  normalized: string;
}

export function parseA1Range(
  raw: unknown
): { ok: true; range: A1Range } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'range 必须是 A1 区域字符串（如 A1:D10）' };
  }
  const match =
    /^([A-Za-z]{1,3})([1-9]\d*)(?::([A-Za-z]{1,3})([1-9]\d*))?$/.exec(
      raw.trim()
    );
  if (!match) {
    return { ok: false, reason: `range 格式非法：${raw}（需如 A1:D10）` };
  }
  const c1 = columnNameToIndex(match[1]!);
  const r1 = Number(match[2]);
  const c2 = match[3] ? columnNameToIndex(match[3]) : c1;
  const r2 = match[4] ? Number(match[4]) : r1;
  if (
    c1 < 1 ||
    c1 > 16384 ||
    c2 < 1 ||
    c2 > 16384 ||
    r1 < 1 ||
    r1 > 1048576 ||
    r2 < 1 ||
    r2 > 1048576
  ) {
    return { ok: false, reason: `range 超出 Excel 有效范围：${raw}` };
  }
  if (c1 > c2 || r1 > r2) {
    return { ok: false, reason: `range 起点不能大于终点：${raw}` };
  }
  const start = `${columnIndexToName(c1)}${r1}`;
  const end = `${columnIndexToName(c2)}${r2}`;
  return {
    ok: true,
    range: {
      r1,
      c1,
      r2,
      c2,
      normalized: c1 === c2 && r1 === r2 ? start : `${start}:${end}`,
    },
  };
}

function rangesOverlap(a: A1Range, b: A1Range): boolean {
  return !(a.c2 < b.c1 || b.c2 < a.c1 || a.r2 < b.r1 || b.r2 < a.r1);
}

function insertAfterSheetData(xml: string, elementXml: string): string {
  const sheetData =
    /<sheetData\b[^>]*>[\s\S]*?<\/sheetData>|<sheetData\b[^>]*\/>/.exec(xml);
  if (sheetData) {
    const at = sheetData.index + sheetData[0].length;
    return xml.slice(0, at) + elementXml + xml.slice(at);
  }
  const close = xml.lastIndexOf('</worksheet>');
  const at = close >= 0 ? close : xml.length;
  return xml.slice(0, at) + elementXml + xml.slice(at);
}

function insertMergeCellsElement(xml: string, elementXml: string): string {
  const sheetData =
    /<sheetData\b[^>]*>[\s\S]*?<\/sheetData>|<sheetData\b[^>]*\/>/.exec(xml);
  let insertAt = sheetData ? sheetData.index + sheetData[0].length : -1;
  const autoFilter =
    /<autoFilter\b[^>]*\/>|<autoFilter\b[^>]*>[\s\S]*?<\/autoFilter>/.exec(xml);
  if (autoFilter && (insertAt < 0 || autoFilter.index >= insertAt)) {
    insertAt = autoFilter.index + autoFilter[0].length;
  }
  if (insertAt < 0) {
    const close = xml.lastIndexOf('</worksheet>');
    insertAt = close >= 0 ? close : xml.length;
  }
  return xml.slice(0, insertAt) + elementXml + xml.slice(insertAt);
}

function readMergeRefs(sheetXml: string): string[] {
  const block =
    /<mergeCells\b[^>]*\/>|<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/.exec(
      sheetXml
    );
  if (!block || /^<mergeCells\b[^>]*\/\s*>$/.test(block[0])) return [];
  const refs: string[] = [];
  const re = /<mergeCell\b[^>]*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block[0]))) {
    const ref = getXmlAttr(match[0], 'ref');
    if (ref) refs.push(ref.toUpperCase());
  }
  return refs;
}

function buildMergeCellsXml(refs: readonly string[]): string {
  return `<mergeCells count="${refs.length}">${refs
    .map((ref) => `<mergeCell ref="${ref}"/>`)
    .join('')}</mergeCells>`;
}

export function mergeXlsxCells(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const rangeResult = parseA1Range(props.range);
    if (!rangeResult.ok) return rangeResult;
    const range = rangeResult.range;
    if (range.c1 === range.c2 && range.r1 === range.r2) {
      return { ok: false, reason: '合并单元格区域至少需要包含两个单元格' };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const existingRefs = readMergeRefs(sheetXml);
    if (existingRefs.includes(range.normalized)) {
      return {
        ok: true,
        buffer,
        summary: `工作表「${resolved.sheetName}」已存在合并区域 ${range.normalized}（原生回退）`,
      };
    }
    for (const existingRef of existingRefs) {
      const parsedExisting = parseA1Range(existingRef);
      if (parsedExisting.ok && rangesOverlap(range, parsedExisting.range)) {
        return {
          ok: false,
          reason: `合并区域 ${range.normalized} 与已有合并区域 ${existingRef} 重叠`,
        };
      }
    }
    const newRefs = [...existingRefs, range.normalized];
    const mergeXml = buildMergeCellsXml(newRefs);
    const block =
      /<mergeCells\b[^>]*\/>|<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/.exec(
        sheetXml
      );
    const nextXml = block
      ? sheetXml.slice(0, block.index) +
        mergeXml +
        sheetXml.slice(block.index + block[0].length)
      : insertMergeCellsElement(sheetXml, mergeXml);
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已合并单元格 ${range.normalized}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `合并单元格失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function unmergeXlsxCells(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const rangeResult = parseA1Range(props.range);
    if (!rangeResult.ok) return rangeResult;
    const range = rangeResult.range;
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const existingRefs = readMergeRefs(sheetXml);
    if (!existingRefs.includes(range.normalized)) {
      return {
        ok: false,
        reason: `找不到合并区域：${range.normalized}`,
      };
    }
    const newRefs = existingRefs.filter((ref) => ref !== range.normalized);
    const block =
      /<mergeCells\b[^>]*\/>|<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/.exec(
        sheetXml
      );
    if (!block) {
      return { ok: false, reason: `工作表缺少 mergeCells 节点` };
    }
    const replacement = newRefs.length > 0 ? buildMergeCellsXml(newRefs) : '';
    const nextXml =
      sheetXml.slice(0, block.index) +
      replacement +
      sheetXml.slice(block.index + block[0].length);
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已取消合并 ${range.normalized}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `取消合并单元格失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── 行高 / 行列隐藏 ──────────────────────────────────────────

const XLSX_WORKSHEET_MAX_ROWS = 1048576;
const XLSX_MAX_COLUMNS = 16384;

function parseRowNumber(
  raw: unknown,
  key: string
): { ok: true; value: number } | { ok: false; reason: string } {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(num) || num < 1 || num > XLSX_WORKSHEET_MAX_ROWS) {
    return {
      ok: false,
      reason: `${key} 必须是 1–${XLSX_WORKSHEET_MAX_ROWS} 的整数`,
    };
  }
  return { ok: true, value: num };
}

function parseHiddenFlag(
  raw: unknown
): { ok: true; value: boolean } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: true };
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  if (typeof raw === 'string') {
    const lowered = raw.trim().toLowerCase();
    if (lowered === 'true' || lowered === '1') return { ok: true, value: true };
    if (lowered === 'false' || lowered === '0') {
      return { ok: true, value: false };
    }
  }
  return { ok: false, reason: 'hidden 必须是布尔值（默认 true）' };
}

function rewriteXlsxRows(
  sheetXml: string,
  updates: Map<number, (openTag: string) => string>,
  insertFor: (row: number) => string
): string {
  const sheetDataPattern =
    /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/;
  const block = sheetDataPattern.exec(sheetXml);
  if (!block) throw new Error('xlsx 工作表缺少 sheetData 节点');
  let openTag: string;
  let inner: string;
  const closeTag = '</sheetData>';
  if (/^<sheetData\b[^>]*\/\s*>$/.test(block[0])) {
    openTag = block[0].replace(/\/\s*>$/, '>');
    inner = '';
  } else {
    openTag = /^<sheetData\b[^>]*>/.exec(block[0])![0];
    inner = block[0].slice(openTag.length, block[0].length - closeTag.length);
  }
  const rowRe = /<row\b[^>]*\/>|<row\b[^>]*>[\s\S]*?<\/row>/g;
  const entries: Array<{
    r: number;
    raw: string;
    start: number;
    end: number;
  }> = [];
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(inner))) {
    const raw = match[0];
    const rowOpen = /^<row\b[^>]*>/.exec(raw)?.[0] ?? raw;
    const r = Number(getXmlAttr(rowOpen, 'r'));
    if (!Number.isInteger(r) || r < 1) continue;
    entries.push({
      r,
      raw,
      start: match.index,
      end: match.index + raw.length,
    });
  }
  const existing = new Set(entries.map((entry) => entry.r));
  const missing = [...updates.keys()]
    .filter((r) => !existing.has(r))
    .sort((a, b) => a - b);
  let missingIndex = 0;
  let out = '';
  let cursor = 0;
  const emitMissingBefore = (limit: number) => {
    while (missingIndex < missing.length && missing[missingIndex]! < limit) {
      const r = missing[missingIndex]!;
      missingIndex += 1;
      out += insertFor(r);
    }
  };
  for (const entry of entries) {
    out += inner.slice(cursor, entry.start);
    emitMissingBefore(entry.r);
    let raw = entry.raw;
    const mutate = updates.get(entry.r);
    if (mutate) {
      const rowOpen = /^<row\b[^>]*>/.exec(raw)![0];
      raw = mutate(rowOpen) + raw.slice(rowOpen.length);
    }
    out += raw;
    cursor = entry.end;
  }
  out += inner.slice(cursor);
  emitMissingBefore(Number.POSITIVE_INFINITY);
  return (
    sheetXml.slice(0, block.index) +
    openTag +
    out +
    closeTag +
    sheetXml.slice(block.index + block[0].length)
  );
}

export function setXlsxRowHeight(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const rowResult = parseRowNumber(props.row, 'row');
    if (!rowResult.ok) return rowResult;
    const row = rowResult.value;
    const heightRaw = props.height;
    const height =
      typeof heightRaw === 'number'
        ? heightRaw
        : typeof heightRaw === 'string' && heightRaw.trim() !== ''
          ? Number(heightRaw.trim())
          : NaN;
    if (!Number.isFinite(height) || height < 0 || height > 409.5) {
      return { ok: false, reason: 'height 必须是 0–409.5 的数值（磅）' };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const heightText = String(Math.round(height * 100) / 100);
    const nextXml = rewriteXlsxRows(
      sheetXml,
      new Map([
        [
          row,
          (openTag: string) =>
            setXmlAttr(
              setXmlAttr(openTag, 'ht', heightText),
              'customHeight',
              '1'
            ),
        ],
      ]),
      (r) => `<row r="${r}" ht="${heightText}" customHeight="1"/>`
    );
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」第 ${row} 行行高已设为 ${heightText} 磅（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置行高失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function parseRowSelection(
  raw: unknown
): { ok: true; rows: number[] } | { ok: false; reason: string } {
  const result = new Set<number>();
  const addRow = (value: number): string | null => {
    if (
      !Number.isInteger(value) ||
      value < 1 ||
      value > XLSX_WORKSHEET_MAX_ROWS
    ) {
      return `rows 中的行号非法：${String(value)}`;
    }
    result.add(value);
    if (result.size > 100000) return 'rows 一次最多指定 100000 行';
    return null;
  };
  if (typeof raw === 'number') {
    const err = addRow(raw);
    return err ? { ok: false, reason: err } : { ok: true, rows: [...result] };
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'number') {
        return { ok: false, reason: 'rows 数组元素必须是行号数字' };
      }
      const err = addRow(item);
      if (err) return { ok: false, reason: err };
    }
    if (result.size === 0) {
      return { ok: false, reason: 'rows 不能为空' };
    }
    return { ok: true, rows: [...result] };
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const segments = raw.split(',');
    for (const segment of segments) {
      const trimmed = segment.trim();
      if (trimmed === '') {
        return { ok: false, reason: `rows 格式非法：${raw}` };
      }
      const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(trimmed);
      if (!match) return { ok: false, reason: `rows 格式非法：${raw}` };
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) : start;
      if (start > end) {
        return { ok: false, reason: `rows 范围起点不能大于终点：${trimmed}` };
      }
      for (let r = start; r <= end; r++) {
        const err = addRow(r);
        if (err) return { ok: false, reason: err };
      }
    }
    return { ok: true, rows: [...result] };
  }
  return {
    ok: false,
    reason: 'rows 必须是行号数字、行号数组或范围字符串（如 2-5,8）',
  };
}

export function setXlsxHideRows(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const rowsResult = parseRowSelection(props.rows);
    if (!rowsResult.ok) return rowsResult;
    const hiddenFlag = parseHiddenFlag(props.hidden);
    if (!hiddenFlag.ok) return hiddenFlag;
    const hidden = hiddenFlag.value;
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const updates = new Map<number, (openTag: string) => string>();
    for (const row of rowsResult.rows) {
      updates.set(row, (openTag: string) =>
        hidden
          ? setXmlAttr(openTag, 'hidden', '1')
          : removeXmlAttr(openTag, 'hidden')
      );
    }
    const nextXml = rewriteXlsxRows(sheetXml, updates, (r) =>
      hidden ? `<row r="${r}" hidden="1"/>` : ''
    );
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已${hidden ? '隐藏' : '取消隐藏'} ${rowsResult.rows.length} 行（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `隐藏行失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function parseColumnSelection(
  raw: unknown
): { ok: true; columns: number[] } | { ok: false; reason: string } {
  if (
    !(
      (typeof raw === 'string' && raw.trim() !== '') ||
      (Array.isArray(raw) && raw.length > 0)
    )
  ) {
    return {
      ok: false,
      reason: 'columns 必须是列字母/范围字符串（如 A:C,E）或非空字符串数组',
    };
  }
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((item) => {
    if (typeof item !== 'string') return [String(item)];
    return item.split(',');
  });
  const columns = new Set<number>();
  for (const part of parts) {
    const trimmed = part.trim();
    const match = /^([A-Za-z]{1,3})(?::([A-Za-z]{1,3}))?$/.exec(trimmed);
    if (!match) {
      return { ok: false, reason: `columns 格式非法：${trimmed || '(空)'}` };
    }
    const start = columnNameToIndex(match[1]!);
    const end = match[2] ? columnNameToIndex(match[2]) : start;
    if (
      start < 1 ||
      start > XLSX_MAX_COLUMNS ||
      end < 1 ||
      end > XLSX_MAX_COLUMNS
    ) {
      return { ok: false, reason: `columns 超出 Excel 有效列范围：${trimmed}` };
    }
    if (start > end) {
      return {
        ok: false,
        reason: `columns 范围起点不能大于终点：${trimmed}`,
      };
    }
    for (let c = start; c <= end; c++) columns.add(c);
  }
  return { ok: true, columns: [...columns].sort((a, b) => a - b) };
}

export function setXlsxHideColumns(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const columnsResult = parseColumnSelection(props.columns);
    if (!columnsResult.ok) return columnsResult;
    const hiddenFlag = parseHiddenFlag(props.hidden);
    if (!hiddenFlag.ok) return hiddenFlag;
    const hidden = hiddenFlag.value;
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const targetColumns = new Set(columnsResult.columns);
    const covered = new Set<number>();
    const segments: Array<{
      min: number;
      max: number;
      base: string;
    }> = [];
    const pushSegment = (column: number, base: string) => {
      const last = segments[segments.length - 1];
      if (last && last.base === base && last.max === column - 1) {
        last.max = column;
        return;
      }
      segments.push({ min: column, max: column, base });
    };
    const colsPattern = /<cols\b[^>]*\/>|<cols\b[^>]*>[\s\S]*?<\/cols>/;
    const existingCols = colsPattern.exec(sheetXml);
    if (existingCols && !/^<cols\b[^>]*\/\s*>$/.test(existingCols[0])) {
      const colsInner = existingCols[0]
        .replace(/^<cols\b[^>]*>/, '')
        .replace(/<\/cols>\s*$/, '');
      const colRe = /<col\b[^>]*\/>/g;
      let match: RegExpExecArray | null;
      while ((match = colRe.exec(colsInner))) {
        const tag = match[0];
        const min = Number(getXmlAttr(tag, 'min'));
        const max = Number(getXmlAttr(tag, 'max'));
        if (
          !Number.isInteger(min) ||
          !Number.isInteger(max) ||
          min < 1 ||
          max > XLSX_MAX_COLUMNS ||
          min > max
        ) {
          continue;
        }
        let base = removeXmlAttr(removeXmlAttr(tag, 'min'), 'max');
        for (let c = min; c <= max; c++) {
          if (targetColumns.has(c)) {
            covered.add(c);
            const targetBase = hidden
              ? setXmlAttr(base, 'hidden', '1')
              : removeXmlAttr(base, 'hidden');
            pushSegment(c, targetBase);
          } else {
            pushSegment(c, base);
          }
        }
      }
    }
    if (hidden) {
      const uncovered = columnsResult.columns.filter((c) => !covered.has(c));
      for (const column of uncovered) {
        pushSegment(column, '<col min="0" max="0" hidden="1"/>');
      }
      segments.sort((a, b) => a.min - b.min);
    }
    let nextXml: string;
    if (segments.length === 0) {
      return {
        ok: true,
        buffer,
        summary: `工作表「${resolved.sheetName}」列已处于${hidden ? '隐藏' : '显示'}状态（原生回退）`,
      };
    }
    const newColsXml = `<cols>${segments
      .map((segment) => {
        return setXmlAttr(
          setXmlAttr(segment.base, 'min', String(segment.min)),
          'max',
          String(segment.max)
        );
      })
      .join('')}</cols>`;
    if (existingCols) {
      nextXml =
        sheetXml.slice(0, existingCols.index) +
        newColsXml +
        sheetXml.slice(existingCols.index + existingCols[0].length);
    } else {
      const sheetDataOpen = /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>/.exec(
        sheetXml
      );
      if (!sheetDataOpen) {
        return { ok: false, reason: 'xlsx 工作表缺少 sheetData 节点' };
      }
      nextXml =
        sheetXml.slice(0, sheetDataOpen.index) +
        newColsXml +
        sheetXml.slice(sheetDataOpen.index);
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」已${hidden ? '隐藏' : '取消隐藏'} ${columnsResult.columns.length} 列（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `隐藏列失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function setXlsxAutoFilter(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetLayoutOutcome {
  try {
    const rawRange = props.range;
    const clear =
      rawRange === undefined ||
      (typeof rawRange === 'string' && rawRange.trim() === '');
    let rangeNormalized: string | undefined;
    if (!clear) {
      const rangeResult = parseA1Range(rawRange);
      if (!rangeResult.ok) return rangeResult;
      rangeNormalized = rangeResult.range.normalized;
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const block =
      /<autoFilter\b[^>]*\/>|<autoFilter\b[^>]*>[\s\S]*?<\/autoFilter>/.exec(
        sheetXml
      );
    if (clear) {
      if (!block) {
        return {
          ok: true,
          buffer,
          summary: `工作表「${resolved.sheetName}」未设置自动筛选（原生回退）`,
        };
      }
      const nextXml =
        sheetXml.slice(0, block.index) +
        sheetXml.slice(block.index + block[0].length);
      const out = rewriteZipEntries(
        buffer,
        new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
      );
      return {
        ok: true,
        buffer: out,
        summary: `工作表「${resolved.sheetName}」已清除自动筛选（原生回退）`,
      };
    }
    const filterXml = `<autoFilter ref="${rangeNormalized}"/>`;
    const nextXml = block
      ? sheetXml.slice(0, block.index) +
        filterXml +
        sheetXml.slice(block.index + block[0].length)
      : insertAfterSheetData(sheetXml, filterXml);
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」自动筛选区域已设为 ${rangeNormalized}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置自动筛选失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
