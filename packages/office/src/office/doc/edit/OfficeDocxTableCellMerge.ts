/**
 * docx 表格单元格合并/取消合并（原生 OOXML，十二批，2026-12-25）：
 * - merge_table_cells：对普通矩形区域写入 w:gridSpan / w:vMerge（restart/continue）并移除被合并单元格；
 * - unmerge_table_cells：还原锚点 gridSpan/vMerge 并补齐空白单元格；
 * - 不支持嵌套/交叉合并（目标区域已有合并属性直接失败）。
 */
import {
  findRowCells,
  locateDocxTable,
  rebuildDocxWithTable,
  rowInnerOf,
  type OfficeDocxTableOutcome,
} from './OfficeDocxTableEdit';
import { rewriteZipEntries } from './ooxmlXml';

interface TableRowInfo {
  range: { start: number; end: number };
  raw: string;
  rowOpen: string;
  rowInner: string;
  cells: Array<{ start: number; end: number; raw: string }>;
}

function getCellGridSpan(cellXml: string): number {
  const match = /<w:gridSpan\b[^>]*\bw:val="(\d+)"/.exec(cellXml);
  if (!match) return 1;
  const value = Number(match[1]);
  return Number.isInteger(value) && value >= 1 ? value : 1;
}

function getCellVMerge(cellXml: string): 'restart' | 'continue' | null {
  const match = /<w:vMerge\b([^>]*?)\/?\s*>/.exec(cellXml);
  if (!match) return null;
  const attrs = match[1] ?? '';
  return /\bw:val="restart"/.test(attrs) ? 'restart' : 'continue';
}

const MERGE_ATTR_PATTERN =
  /<w:(?:gridSpan|vMerge)\b[^>]*\/>|<w:(?:gridSpan|vMerge)\b[^>]*>[\s\S]*?<\/w:(?:gridSpan|vMerge)>/g;

function stripMergeAttrs(cellXml: string): string {
  return cellXml.replace(MERGE_ATTR_PATTERN, '');
}

function getCellWidth(cellXml: string): number {
  const match = /<w:tcW\b[^>]*\bw:w="(\d+)"/.exec(cellXml);
  const width = match ? Number(match[1]) : NaN;
  return Number.isFinite(width) && width > 0 ? width : 900;
}

function setCellMergeAttributes(
  cellXml: string,
  gridSpan: number,
  vMerge: 'restart' | 'continue' | null
): string {
  const cleaned = stripMergeAttrs(cellXml);
  const elements =
    (gridSpan > 1 ? `<w:gridSpan w:val="${gridSpan}"/>` : '') +
    (vMerge === null
      ? ''
      : `<w:vMerge${vMerge === 'restart' ? ' w:val="restart"' : ''}/>`);
  if (elements === '') return cleaned;
  const tcOpen = /^<w:tc\b[^>]*>/.exec(cleaned)?.[0];
  if (!tcOpen) return cleaned;
  if (/\/\s*>$/.test(tcOpen)) {
    const open = tcOpen.replace(/\/\s*>$/, '>');
    return `${open}<w:tcPr>${elements}</w:tcPr></w:tc>`;
  }
  const tcPrPattern = /<w:tcPr\b[^>]*\/>|<w:tcPr\b[^>]*>[\s\S]*?<\/w:tcPr>/;
  const tcPrMatch = tcPrPattern.exec(cleaned);
  if (!tcPrMatch) {
    return (
      cleaned.slice(0, tcOpen.length) +
      `<w:tcPr>${elements}</w:tcPr>` +
      cleaned.slice(tcOpen.length)
    );
  }
  const tcPr = tcPrMatch[0];
  let updatedTcPr: string;
  if (/^<w:tcPr\b[^>]*\/\s*>$/.test(tcPr)) {
    const open = tcPr.replace(/\/\s*>$/, '>');
    updatedTcPr = `${open}${elements}</w:tcPr>`;
  } else {
    const prOpen = /^<w:tcPr\b[^>]*>/.exec(tcPr)?.[0] ?? '<w:tcPr>';
    const prClose = tcPr.lastIndexOf('</w:tcPr>');
    if (prClose < 0) return cleaned;
    const prInner = tcPr.slice(prOpen.length, prClose);
    const tcWMatch = /<w:tcW\b[^>]*\/>|<w:tcW\b[^>]*>[\s\S]*?<\/w:tcW>/.exec(
      prInner
    );
    const insertAt = tcWMatch ? tcWMatch.index + tcWMatch[0].length : 0;
    const newInner =
      prInner.slice(0, insertAt) + elements + prInner.slice(insertAt);
    updatedTcPr = `${prOpen}${newInner}</w:tcPr>`;
  }
  return (
    cleaned.slice(0, tcPrMatch.index) +
    updatedTcPr +
    cleaned.slice(tcPrMatch.index + tcPrMatch[0].length)
  );
}

function clearCellContent(cellXml: string): string {
  const tcOpen = /^<w:tc\b[^>]*>/.exec(cellXml)?.[0];
  if (!tcOpen || /\/\s*>$/.test(tcOpen)) return cellXml;
  const closeIndex = cellXml.lastIndexOf('</w:tc>');
  if (closeIndex < tcOpen.length) return cellXml;
  const inner = cellXml.slice(tcOpen.length, closeIndex);
  const tcPrMatch = /<w:tcPr\b[^>]*\/>|<w:tcPr\b[^>]*>[\s\S]*?<\/w:tcPr>/.exec(
    inner
  );
  const prefix = tcPrMatch
    ? inner.slice(0, tcPrMatch.index + tcPrMatch[0].length)
    : '';
  return `${tcOpen}${prefix}<w:p/></w:tc>`;
}

function buildEmptyCell(width: number): string {
  return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr><w:p/></w:tc>`;
}

function parseTableRows(tableInner: string): TableRowInfo[] {
  const rows: TableRowInfo[] = [];
  const rowRe = /<w:tr\b[^>]*\/>|<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g;
  const ranges: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(tableInner))) {
    ranges.push({
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  for (const range of ranges) {
    const raw = tableInner.slice(range.start, range.end);
    const rowOpen = /^<w:tr\b[^>]*>/.exec(raw)?.[0] ?? raw;
    if (/\/\s*>$/.test(rowOpen)) {
      rows.push({
        range,
        raw,
        rowOpen,
        rowInner: '',
        cells: [],
      });
      continue;
    }
    const rowInner = rowInnerOf(raw);
    const cellRanges = findRowCells(raw);
    rows.push({
      range,
      raw,
      rowOpen,
      rowInner,
      cells: cellRanges.map((c) => ({
        start: c.start,
        end: c.end,
        raw: rowInner.slice(c.start, c.end),
      })),
    });
  }
  return rows;
}

function rebuildRow(
  row: TableRowInfo,
  transformCells: (
    cellIndex: number,
    cellRaw: string
  ) => { replaceWith: string; remove?: boolean } | null
): string {
  if (row.cells.length === 0) return row.raw;
  let inner = '';
  let cursor = 0;
  row.cells.forEach((cell, idx) => {
    inner += row.rowInner.slice(cursor, cell.start);
    const result = transformCells(idx, cell.raw);
    if (result === null) {
      inner += cell.raw;
    } else if (!result.remove) {
      inner += result.replaceWith;
    }
    cursor = cell.end;
  });
  inner += row.rowInner.slice(cursor);
  return `${row.rowOpen}${inner}</w:tr>`;
}

function rebuildTableInner(
  tableInner: string,
  rows: TableRowInfo[],
  replacements: Map<number, string>
): string {
  let out = '';
  let cursor = 0;
  rows.forEach((row, idx) => {
    out += tableInner.slice(cursor, row.range.start);
    out += replacements.get(idx) ?? row.raw;
    cursor = row.range.end;
  });
  out += tableInner.slice(cursor);
  return out;
}

function parseCellPath(
  path: string
): { tableIndex: number; rowIndex: number; cellIndex: number } | null {
  const match = /^\/body\/tbl\[(\d+)\]\/row\[(\d+)\]\/cell\[(\d+)\]$/.exec(
    path
  );
  if (!match) return null;
  const tableIndex = Number(match[1]);
  const rowIndex = Number(match[2]);
  const cellIndex = Number(match[3]);
  if (
    !Number.isInteger(tableIndex) ||
    tableIndex < 1 ||
    !Number.isInteger(rowIndex) ||
    rowIndex < 1 ||
    !Number.isInteger(cellIndex) ||
    cellIndex < 1
  ) {
    return null;
  }
  return { tableIndex, rowIndex, cellIndex };
}

function parseSpanCount(
  raw: unknown,
  label: string
): { ok: true; value: number } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: 1 };
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    return { ok: false, reason: `${label} 必须是 1–1000 的整数` };
  }
  return { ok: true, value };
}

export function mergeDocxTableCells(
  buffer: Buffer,
  path: string,
  props: Record<string, unknown>
): OfficeDocxTableOutcome {
  try {
    const parsed = parseCellPath(path);
    if (!parsed) {
      return {
        ok: false,
        reason: `merge_table_cells 仅支持 /body/tbl[N]/row[R]/cell[C]（收到：${path || '(空)'}）`,
      };
    }
    const rowsResult = parseSpanCount(props.rows, 'rows');
    if (!rowsResult.ok) return rowsResult;
    const colsResult = parseSpanCount(props.cols, 'cols');
    if (!colsResult.ok) return colsResult;
    const rowCount = rowsResult.value;
    const colCount = colsResult.value;
    if (rowCount * colCount <= 1) {
      return {
        ok: false,
        reason: 'merge_table_cells 至少需要合并 2 个单元格（rows×cols > 1）',
      };
    }
    const located = locateDocxTable(buffer, parsed.tableIndex);
    if (!located.ok) return located;
    const tableRows = parseTableRows(located.tableInner);
    if (
      parsed.rowIndex + rowCount - 1 > tableRows.length ||
      parsed.cellIndex + colCount - 1 > 100000
    ) {
      return {
        ok: false,
        reason: `合并区域越界：/body/tbl[${parsed.tableIndex}]/row[${parsed.rowIndex}]/cell[${parsed.cellIndex}] + ${rowCount}×${colCount}（共 ${tableRows.length} 行）`,
      };
    }
    const rowStartIdx = parsed.rowIndex - 1;
    const cellStartIdx = parsed.cellIndex - 1;
    for (let r = rowStartIdx; r < rowStartIdx + rowCount; r++) {
      const row = tableRows[r]!;
      if (cellStartIdx + colCount > row.cells.length) {
        return {
          ok: false,
          reason: `合并区域越界：第 ${r + 1} 行只有 ${row.cells.length} 个单元格`,
        };
      }
      for (let c = cellStartIdx; c < cellStartIdx + colCount; c++) {
        const cell = row.cells[c]!;
        if (
          getCellGridSpan(cell.raw) !== 1 ||
          getCellVMerge(cell.raw) !== null
        ) {
          return {
            ok: false,
            reason: `目标区域包含已合并单元格（第 ${r + 1} 行第 ${c + 1} 列），暂不支持嵌套/交叉合并`,
          };
        }
      }
    }
    const replacements = new Map<number, string>();
    for (let r = rowStartIdx; r < rowStartIdx + rowCount; r++) {
      const row = tableRows[r]!;
      const isFirstRow = r === rowStartIdx;
      const vMerge =
        rowCount > 1 ? (isFirstRow ? 'restart' : 'continue') : null;
      const updatedRow = rebuildRow(row, (cellIdx, cellRaw) => {
        if (cellIdx < cellStartIdx) return null;
        if (cellIdx === cellStartIdx) {
          let next = setCellMergeAttributes(
            cellRaw,
            colCount > 1 ? colCount : 1,
            vMerge
          );
          if (!isFirstRow) next = clearCellContent(next);
          return { replaceWith: next };
        }
        if (cellIdx < cellStartIdx + colCount) {
          return { replaceWith: '', remove: true };
        }
        return null;
      });
      replacements.set(r, updatedRow);
    }
    const newTableInner = rebuildTableInner(
      located.tableInner,
      tableRows,
      replacements
    );
    const newDoc = rebuildDocxWithTable(
      located.docXml,
      located.body,
      located.tableRange,
      `${located.tableOpen}${newTableInner}</w:tbl>`
    );
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格 /body/tbl[${parsed.tableIndex}] 的 ${rowCount}×${colCount} 单元格区域已合并（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `合并表格单元格失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function unmergeDocxTableCells(
  buffer: Buffer,
  path: string
): OfficeDocxTableOutcome {
  try {
    const parsed = parseCellPath(path);
    if (!parsed) {
      return {
        ok: false,
        reason: `unmerge_table_cells 仅支持 /body/tbl[N]/row[R]/cell[C]（收到：${path || '(空)'}）`,
      };
    }
    const located = locateDocxTable(buffer, parsed.tableIndex);
    if (!located.ok) return located;
    const tableRows = parseTableRows(located.tableInner);
    const rowIdx = parsed.rowIndex - 1;
    const cellIdx = parsed.cellIndex - 1;
    if (rowIdx >= tableRows.length) {
      return {
        ok: false,
        reason: `找不到表格行 /body/tbl[${parsed.tableIndex}]/row[${parsed.rowIndex}]（共 ${tableRows.length} 行）`,
      };
    }
    const targetRow = tableRows[rowIdx]!;
    if (cellIdx >= targetRow.cells.length) {
      return {
        ok: false,
        reason: `找不到单元格 /body/tbl[${parsed.tableIndex}]/row[${parsed.rowIndex}]/cell[${parsed.cellIndex}]（该行共 ${targetRow.cells.length} 个单元格）`,
      };
    }
    const targetCell = targetRow.cells[cellIdx]!.raw;
    const targetV = getCellVMerge(targetCell);
    let span = getCellGridSpan(targetCell);
    if (span <= 1 && targetV === null) {
      return {
        ok: false,
        reason: `目标单元格 /body/tbl[${parsed.tableIndex}]/row[${parsed.rowIndex}]/cell[${parsed.cellIndex}] 不是合并单元格`,
      };
    }
    let top = rowIdx;
    let bottom = rowIdx;
    if (targetV !== null) {
      if (targetV === 'continue') {
        let k = rowIdx;
        let found = -1;
        while (k >= 0) {
          const cell = tableRows[k]!.cells[cellIdx];
          if (!cell) break;
          const v = getCellVMerge(cell.raw);
          if (v === null) break;
          if (v === 'restart') {
            found = k;
            break;
          }
          k -= 1;
        }
        if (found < 0) {
          return {
            ok: false,
            reason: '找不到纵向合并区域的起始单元格（缺少 w:vMerge restart）',
          };
        }
        top = found;
      }
      let k = top;
      while (k < tableRows.length) {
        const cell = tableRows[k]!.cells[cellIdx];
        if (!cell || getCellVMerge(cell.raw) === null) break;
        bottom = k;
        k += 1;
      }
      const anchor = tableRows[top]!.cells[cellIdx]!.raw;
      span = Math.max(span, getCellGridSpan(anchor));
    }
    if (span < 1) span = 1;
    if (top === bottom && span <= 1) {
      return {
        ok: false,
        reason: '合并区域无效（无法确定 gridSpan/vMerge）',
      };
    }
    for (let r = top; r <= bottom; r++) {
      if (!tableRows[r]!.cells[cellIdx]) {
        return {
          ok: false,
          reason: `合并区域不完整：第 ${r + 1} 行缺少第 ${cellIdx + 1} 个单元格`,
        };
      }
    }
    const replacements = new Map<number, string>();
    for (let r = top; r <= bottom; r++) {
      const row = tableRows[r]!;
      const anchorRaw = row.cells[cellIdx]!.raw;
      const width = getCellWidth(anchorRaw);
      const cleanedAnchor = stripMergeAttrs(anchorRaw);
      const anchorContent =
        r === top ? cleanedAnchor : clearCellContent(cleanedAnchor);
      const extraCells =
        span > 1
          ? Array.from({ length: span - 1 })
              .map(() => buildEmptyCell(width))
              .join('')
          : '';
      const updatedRow = rebuildRow(row, (idx, _cellRaw) => {
        if (idx === cellIdx) {
          return { replaceWith: anchorContent + extraCells };
        }
        return null;
      });
      replacements.set(r, updatedRow);
    }
    const newTableInner = rebuildTableInner(
      located.tableInner,
      tableRows,
      replacements
    );
    const newDoc = rebuildDocxWithTable(
      located.docXml,
      located.body,
      located.tableRange,
      `${located.tableOpen}${newTableInner}</w:tbl>`
    );
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格 /body/tbl[${parsed.tableIndex}]/row[${parsed.rowIndex}]/cell[${parsed.cellIndex}] 的合并已取消（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `取消合并表格单元格失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
