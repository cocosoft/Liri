/**
 * docx 表格行编辑（原生 OOXML，2026-12-25 四批）：
 * - add：parent=/body/tbl[N] + type=row + props.values 追加行（克隆末行样式）
 * - remove：/body/tbl[N]/row[M] 删除指定行（保留至少一行）
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges, readDocxBody } from './NativeOfficeEdit';
import { rewriteZipEntries, xmlEscape } from './ooxmlXml';

export type OfficeDocxTableOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

function normalizeRowValues(raw: unknown): string[] | null {
  if (typeof raw === 'string') return [raw];
  if (!Array.isArray(raw)) return null;
  if (
    raw.some(
      (item) =>
        typeof item !== 'string' &&
        typeof item !== 'number' &&
        typeof item !== 'boolean'
    )
  ) {
    return null;
  }
  return raw.map((item) => String(item));
}

function replaceAllTextInCell(cellXml: string, value: string): string {
  const escaped = xmlEscape(value);
  let replaced = false;
  const withText = cellXml.replace(
    /<w:t\b([^>]*?)(?:\/>|>([\s\S]*?)<\/w:t>)/g,
    (_full, rawAttrs: string) => {
      const attrs = rawAttrs.replace(/\/\s*$/, '');
      if (!replaced) {
        replaced = true;
        const preserve =
          /^\s|\s$/.test(value) && !/xml:space\s*=/.test(attrs)
            ? `${attrs} xml:space="preserve"`
            : attrs;
        return `<w:t${preserve}>${escaped}</w:t>`;
      }
      return `<w:t${attrs}></w:t>`;
    }
  );
  if (replaced) return withText;
  const run = `<w:r><w:t${
    /^\s|\s$/.test(value) ? ' xml:space="preserve"' : ''
  }>${escaped}</w:t></w:r>`;
  const paraClose = withText.lastIndexOf('</w:p>');
  if (paraClose >= 0) {
    return withText.slice(0, paraClose) + run + withText.slice(paraClose);
  }
  const cellClose = withText.lastIndexOf('</w:tc>');
  if (cellClose < 0) return withText;
  return (
    withText.slice(0, cellClose) +
    `<w:p>${run}</w:p>` +
    withText.slice(cellClose)
  );
}

function buildRowWithValues(rowXml: string, values: readonly string[]): string {
  const cells = findDirectChildTagRanges(rowXml, 'w:tc');
  if (cells.length === 0) {
    const inner = values
      .map(
        (value) =>
          `<w:tc><w:p><w:r><w:t${
            /^\s|\s$/.test(value) ? ' xml:space="preserve"' : ''
          }>${xmlEscape(value)}</w:t></w:r></w:p></w:tc>`
      )
      .join('');
    return `<w:tr>${inner}</w:tr>`;
  }
  const updatedCells: string[] = [];
  for (let i = 0; i < cells.length; i++) {
    const cellXml = rowXml.slice(cells[i]!.start, cells[i]!.end);
    updatedCells.push(replaceAllTextInCell(cellXml, values[i] ?? ''));
  }
  for (let i = cells.length; i < values.length; i++) {
    const template = rowXml.slice(
      cells[cells.length - 1]!.start,
      cells[cells.length - 1]!.end
    );
    updatedCells.push(replaceAllTextInCell(template, values[i]!));
  }
  const openTag = /^<w:tr\b[^>]*>/.exec(rowXml)?.[0] ?? '<w:tr>';
  const closeIndex = rowXml.lastIndexOf('</w:tr>');
  const prefix = rowXml.slice(0, openTag.length);
  const suffix = closeIndex >= 0 ? rowXml.slice(closeIndex) : '</w:tr>';
  return prefix + updatedCells.join('') + suffix;
}

function normalizeTableRows(raw: unknown): string[][] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const rows: string[][] = [];
  let columnCount = 0;
  for (const row of raw) {
    if (!Array.isArray(row) || row.length === 0) return null;
    if (
      row.some(
        (cell) =>
          typeof cell !== 'string' &&
          typeof cell !== 'number' &&
          typeof cell !== 'boolean'
      )
    ) {
      return null;
    }
    columnCount = Math.max(columnCount, row.length);
    rows.push(row.map((cell) => String(cell)));
  }
  if (columnCount === 0) return null;
  return rows.map((row) => {
    const padded = [...row];
    while (padded.length < columnCount) padded.push('');
    return padded;
  });
}

function buildDocxParagraphsForCell(value: string): string {
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  return lines
    .map((line) => {
      if (line === '') return '<w:p/>';
      const space = /^\s|\s$/.test(line) ? ' xml:space="preserve"' : '';
      return `<w:p><w:r><w:t${space}>${xmlEscape(line)}</w:t></w:r></w:p>`;
    })
    .join('');
}

function buildDocxTableXml(rows: readonly string[][]): string {
  const columnCount = rows[0]!.length;
  const baseWidth = Math.floor(9000 / columnCount);
  const colWidths = rows[0]!.map((_, index) =>
    index === columnCount - 1 ? 9000 - baseWidth * (columnCount - 1) : baseWidth
  );
  const grid = colWidths.map((width) => `<w:gridCol w:w="${width}"/>`).join('');
  const trs = rows
    .map((row) => {
      const cells = row
        .map(
          (cell, index) =>
            `<w:tc><w:tcPr><w:tcW w:w="${colWidths[index] ?? baseWidth}" w:type="dxa"/></w:tcPr>${buildDocxParagraphsForCell(cell)}</w:tc>`
        )
        .join('');
      return `<w:tr>${cells}</w:tr>`;
    })
    .join('');
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
    '</w:tblBorders><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" ' +
    'w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>' +
    `<w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`
  );
}

export function insertDocxTable(
  buffer: Buffer,
  parent: string,
  type: string,
  props: Record<string, unknown>
): OfficeDocxTableOutcome {
  try {
    if (type !== 'table') {
      return {
        ok: false,
        reason: `docx 新建表格仅支持 type=table（收到 type=${type || '(空)'}）`,
      };
    }
    if (parent !== '' && parent !== '/body') {
      return {
        ok: false,
        reason: `docx 新建表格仅支持 parent=/body（收到 parent=${parent}）`,
      };
    }
    const rows = normalizeTableRows(props.rows);
    if (!rows) {
      return {
        ok: false,
        reason:
          'docx 新建表格需要 props.rows（非空二维数组，单元格为字符串/数字/布尔）',
      };
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const docXml = zip.readText('word/document.xml');
    const body = readDocxBody(docXml);
    if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
    const tableXml = buildDocxTableXml(rows);
    const sectPrs = findDirectChildTagRanges(body.bodyXml, 'w:sectPr');
    const insertAt =
      sectPrs.length > 0
        ? sectPrs[sectPrs.length - 1]!.start
        : body.bodyXml.length;
    const newBody =
      body.bodyXml.slice(0, insertAt) + tableXml + body.bodyXml.slice(insertAt);
    const newDoc =
      docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `docx 正文末尾已新增表格（${rows.length} 行 ${rows[0]!.length} 列，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `docx 新建表格失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function addDocxTableRow(
  buffer: Buffer,
  parent: string,
  type: string,
  props: Record<string, unknown>
): OfficeDocxTableOutcome {
  try {
    if (type !== 'row') {
      return {
        ok: false,
        reason: `docx 表格 add 仅支持 type=row（收到 type=${type || '(空)'}）`,
      };
    }
    const tableMatch = /^\/body\/tbl\[(\d+)\]$/.exec(parent);
    if (!tableMatch) {
      return {
        ok: false,
        reason: `docx 表格 add 仅支持 parent=/body/tbl[N]（收到 parent=${parent || '(空)'}）`,
      };
    }
    const tableIndex = Number(tableMatch[1]);
    if (!Number.isInteger(tableIndex) || tableIndex < 1) {
      return { ok: false, reason: `表格序号非法：${tableMatch[1]}` };
    }
    const values = normalizeRowValues(props.values);
    if (!values || values.length === 0) {
      return {
        ok: false,
        reason: 'docx 表格 add 需要 props.values（非空字符串或标量数组）',
      };
    }
    let insertRowIndex: number | undefined;
    if (props.index !== undefined) {
      const rawIndex =
        typeof props.index === 'number'
          ? props.index
          : typeof props.index === 'string' && props.index.trim() !== ''
            ? Number(props.index.trim())
            : NaN;
      if (!Number.isInteger(rawIndex) || rawIndex < 1) {
        return { ok: false, reason: 'index 必须是 1-based 正整数（行序号）' };
      }
      insertRowIndex = rawIndex;
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const docXml = zip.readText('word/document.xml');
    const body = readDocxBody(docXml);
    if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
    const tables = findDirectChildTagRanges(body.bodyXml, 'w:tbl');
    if (tables.length === 0) {
      return { ok: false, reason: 'docx 正文不包含表格' };
    }
    if (tableIndex > tables.length) {
      return {
        ok: false,
        reason: `找不到表格 /body/tbl[${tableIndex}]（共 ${tables.length} 个表格）`,
      };
    }
    const tableRange = tables[tableIndex - 1]!;
    const tableXml = body.bodyXml.slice(tableRange.start, tableRange.end);
    let tableOpen: string;
    let tableInner: string;
    if (/^<w:tbl\b[^>]*\/\s*>$/.test(tableXml.trim())) {
      tableOpen = tableXml.replace(/\/\s*>$/, '>');
      tableInner = '';
    } else {
      const openTag = /^<w:tbl\b[^>]*>/.exec(tableXml)?.[0];
      const tableClose = tableXml.lastIndexOf('</w:tbl>');
      if (!openTag || tableClose < 0) {
        return { ok: false, reason: '表格 XML 缺少 w:tbl 闭合标签' };
      }
      tableOpen = openTag;
      tableInner = tableXml.slice(openTag.length, tableClose);
    }
    const rows = findDirectChildTagRanges(tableInner, 'w:tr');
    if (insertRowIndex !== undefined && insertRowIndex > rows.length + 1) {
      return {
        ok: false,
        reason: `插入行位置超出范围：index=${insertRowIndex}（表格共 ${rows.length} 行，可插入 1–${rows.length + 1}）`,
      };
    }
    let newRowXml: string;
    if (rows.length > 0) {
      const refRange =
        insertRowIndex !== undefined && insertRowIndex <= rows.length
          ? rows[insertRowIndex - 1]!
          : rows[rows.length - 1]!;
      const refRow = tableInner.slice(refRange.start, refRange.end);
      newRowXml = buildRowWithValues(refRow, values);
    } else {
      newRowXml = buildRowWithValues('<w:tr></w:tr>', values);
    }
    const newTableInner =
      insertRowIndex !== undefined && insertRowIndex <= rows.length
        ? tableInner.slice(0, rows[insertRowIndex - 1]!.start) +
          newRowXml +
          tableInner.slice(rows[insertRowIndex - 1]!.start)
        : tableInner + newRowXml;
    const newTable = `${tableOpen}${newTableInner}</w:tbl>`;
    const newBody =
      body.bodyXml.slice(0, tableRange.start) +
      newTable +
      body.bodyXml.slice(tableRange.end);
    const newDoc =
      docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary:
        insertRowIndex !== undefined && insertRowIndex <= rows.length
          ? `docx 表格 /body/tbl[${tableIndex}] 已在第 ${insertRowIndex} 行前插入新行（现共 ${rows.length + 1} 行，原生回退）`
          : `docx 表格 /body/tbl[${tableIndex}] 已追加第 ${rows.length + 1} 行（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `docx 表格追加行失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function removeDocxTableRow(
  buffer: Buffer,
  path: string
): OfficeDocxTableOutcome {
  return removeDocxTableRowImpl(buffer, path);
}

export function locateDocxTable(
  buffer: Buffer,
  tableIndex: number
):
  | {
      ok: true;
      docXml: string;
      body: {
        bodyStart: number;
        bodyClose: number;
        bodyXml: string;
      };
      tableRange: { start: number; end: number };
      tableOpen: string;
      tableInner: string;
    }
  | { ok: false; reason: string } {
  const zip = ZipArchive.open(buffer);
  if (!zip.names().includes('word/document.xml')) {
    return { ok: false, reason: 'docx 缺少 word/document.xml' };
  }
  const docXml = zip.readText('word/document.xml');
  const body = readDocxBody(docXml);
  if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
  const tables = findDirectChildTagRanges(body.bodyXml, 'w:tbl');
  if (tableIndex > tables.length) {
    return {
      ok: false,
      reason: `找不到表格 /body/tbl[${tableIndex}]（共 ${tables.length} 个表格）`,
    };
  }
  const tableRange = tables[tableIndex - 1]!;
  const tableXml = body.bodyXml.slice(tableRange.start, tableRange.end);
  const tableOpen = /^<w:tbl\b[^>]*>/.exec(tableXml)?.[0];
  const tableClose = tableXml.lastIndexOf('</w:tbl>');
  if (!tableOpen || tableClose < 0) {
    return { ok: false, reason: '表格 XML 缺少 w:tbl 闭合标签' };
  }
  return {
    ok: true,
    docXml,
    body,
    tableRange,
    tableOpen,
    tableInner: tableXml.slice(tableOpen.length, tableClose),
  };
}

function normalizeColumnValues(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  if (
    raw.some(
      (item) =>
        typeof item !== 'string' &&
        typeof item !== 'number' &&
        typeof item !== 'boolean'
    )
  ) {
    return null;
  }
  return raw.map((item) => String(item));
}

export function rebuildDocxWithTable(
  docXml: string,
  body: { bodyStart: number; bodyClose: number; bodyXml: string },
  tableRange: { start: number; end: number },
  newTableXml: string
): string {
  const newBody =
    body.bodyXml.slice(0, tableRange.start) +
    newTableXml +
    body.bodyXml.slice(tableRange.end);
  return (
    docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose)
  );
}

function extractGridInfo(tableInner: string):
  | {
      ok: true;
      gridRange: { start: number; end: number };
      gridXml: string;
      colCount: number;
      lastWidth: number;
    }
  | { ok: false; reason: string } {
  const grids = findDirectChildTagRanges(tableInner, 'w:tblGrid');
  if (grids.length === 0) {
    return { ok: false, reason: 'docx 表格缺少 w:tblGrid 节点' };
  }
  const gridRange = grids[0]!;
  const gridXml = tableInner.slice(gridRange.start, gridRange.end);
  const cols = gridXml.match(/<w:gridCol\b[^>]*\/>/g) ?? [];
  const lastCol = cols[cols.length - 1];
  const widthMatch = lastCol ? /\bw:w="(\d+)"/.exec(lastCol) : null;
  return {
    ok: true,
    gridRange,
    gridXml,
    colCount: cols.length,
    lastWidth: widthMatch ? Number(widthMatch[1]) : 900,
  };
}

export function rowInnerOf(rowXml: string): string {
  if (/^<w:tr\b[^>]*\/\s*>$/.test(rowXml.trim())) return '';
  const open = /^<w:tr\b[^>]*>/.exec(rowXml)?.[0];
  const close = rowXml.lastIndexOf('</w:tr>');
  if (!open || close < open.length) return '';
  return rowXml.slice(open.length, close);
}

export function findRowCells(
  rowXml: string
): Array<{ start: number; end: number }> {
  const inner = rowInnerOf(rowXml);
  if (inner === '') return [];
  return findDirectChildTagRanges(inner, 'w:tc');
}

function rowBodyOffset(rowXml: string): number {
  return /^<w:tr\b[^>]*>/.exec(rowXml)?.[0]?.length ?? 0;
}

function buildMinimalCellXml(value: string, width: number): string {
  const escaped = xmlEscape(value);
  const space = /^\s|\s$/.test(value) ? ' xml:space="preserve"' : '';
  return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr><w:p><w:r><w:t${space}>${escaped}</w:t></w:r></w:p></w:tc>`;
}

export function addDocxTableColumn(
  buffer: Buffer,
  parent: string,
  type: string,
  props: Record<string, unknown>
): OfficeDocxTableOutcome {
  try {
    if (type !== 'column') {
      return {
        ok: false,
        reason: `docx 表格添加列仅支持 type=column（收到 type=${type || '(空)'}）`,
      };
    }
    const tableMatch = /^\/body\/tbl\[(\d+)\]$/.exec(parent);
    if (!tableMatch) {
      return {
        ok: false,
        reason: `docx 表格添加列仅支持 parent=/body/tbl[N]（收到 parent=${parent || '(空)'}）`,
      };
    }
    const tableIndex = Number(tableMatch[1]);
    if (!Number.isInteger(tableIndex) || tableIndex < 1) {
      return { ok: false, reason: `表格序号非法：${tableMatch[1]}` };
    }
    const values = normalizeColumnValues(props.values);
    if (values === null) {
      return {
        ok: false,
        reason:
          'docx 表格添加列 props.values 必须是标量数组（字符串/数字/布尔）',
      };
    }
    let insertColIndex: number | undefined;
    if (props.index !== undefined) {
      const rawIndex =
        typeof props.index === 'number'
          ? props.index
          : typeof props.index === 'string' && props.index.trim() !== ''
            ? Number(props.index.trim())
            : NaN;
      if (!Number.isInteger(rawIndex) || rawIndex < 1) {
        return { ok: false, reason: 'index 必须是 1-based 正整数（列序号）' };
      }
      insertColIndex = rawIndex;
    }
    const located = locateDocxTable(buffer, tableIndex);
    if (!located.ok) return located;
    const { tableInner, tableOpen } = located;
    const rows = findDirectChildTagRanges(tableInner, 'w:tr');
    if (rows.length === 0) {
      return { ok: false, reason: 'docx 表格没有任何行，无法追加列' };
    }
    const grid = extractGridInfo(tableInner);
    if (!grid.ok) return grid;
    if (insertColIndex !== undefined && insertColIndex > grid.colCount + 1) {
      return {
        ok: false,
        reason: `插入列位置超出范围：index=${insertColIndex}（表格共 ${grid.colCount} 列，可插入 1–${grid.colCount + 1}）`,
      };
    }
    const insertBeforeCol =
      insertColIndex !== undefined && insertColIndex <= grid.colCount
        ? insertColIndex - 1
        : grid.colCount;
    const newCellWidth = grid.lastWidth;
    let cursor = 0;
    let newTableInner = '';
    rows.forEach((rowRange, rowIdx) => {
      newTableInner += tableInner.slice(cursor, rowRange.start);
      const rowXml = tableInner.slice(rowRange.start, rowRange.end);
      const selfClosing = /^<w:tr\b[^>]*\/\s*>$/.test(rowXml.trim());
      const rowClose = '</w:tr>';
      const rowInner = rowInnerOf(rowXml);
      const cells = findRowCells(rowXml);
      const value = values?.[rowIdx] ?? '';
      const refCellIdx =
        cells.length > 0 ? Math.min(insertBeforeCol, cells.length - 1) : -1;
      const refCell =
        refCellIdx >= 0
          ? rowInner.slice(cells[refCellIdx]!.start, cells[refCellIdx]!.end)
          : null;
      const newCell = refCell
        ? replaceAllTextInCell(refCell, value)
        : buildMinimalCellXml(value, newCellWidth);
      let updatedRow: string;
      if (selfClosing) {
        const open = rowXml.trim().replace(/\/\s*>$/, '>');
        updatedRow = `${open}${newCell}</w:tr>`;
      } else if (insertBeforeCol < cells.length) {
        const insertAt = rowBodyOffset(rowXml) + cells[insertBeforeCol]!.start;
        updatedRow =
          rowXml.slice(0, insertAt) + newCell + rowXml.slice(insertAt);
      } else {
        const closeIndex = rowXml.lastIndexOf(rowClose);
        updatedRow =
          rowXml.slice(0, closeIndex) + newCell + rowXml.slice(closeIndex);
      }
      newTableInner += updatedRow;
      cursor = rowRange.end;
    });
    newTableInner += tableInner.slice(cursor);
    const gridAfterRows = extractGridInfo(newTableInner);
    if (!gridAfterRows.ok) return gridAfterRows;
    const gridXml = gridAfterRows.gridXml;
    const gridCol = `<w:gridCol w:w="${newCellWidth}"/>`;
    let newGridXml: string;
    if (/^<w:tblGrid\b[^>]*\/\s*>$/.test(gridXml.trim())) {
      const open = gridXml.trim().replace(/\/\s*>$/, '>');
      newGridXml = `${open}${gridCol}</w:tblGrid>`;
    } else {
      const colTags = [...gridXml.matchAll(/<w:gridCol\b[^>]*\/>/g)];
      if (insertBeforeCol < colTags.length) {
        const insertAt = colTags[insertBeforeCol]!.index!;
        newGridXml =
          gridXml.slice(0, insertAt) + gridCol + gridXml.slice(insertAt);
      } else {
        const closeIndex = gridXml.lastIndexOf('</w:tblGrid>');
        if (closeIndex < 0) {
          return { ok: false, reason: 'w:tblGrid XML 缺少闭合标签' };
        }
        newGridXml =
          gridXml.slice(0, closeIndex) + gridCol + gridXml.slice(closeIndex);
      }
    }
    newTableInner =
      newTableInner.slice(0, gridAfterRows.gridRange.start) +
      newGridXml +
      newTableInner.slice(gridAfterRows.gridRange.end);
    const newDoc = rebuildDocxWithTable(
      located.docXml,
      located.body,
      located.tableRange,
      `${tableOpen}${newTableInner}</w:tbl>`
    );
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary:
        insertColIndex !== undefined && insertColIndex <= grid.colCount
          ? `docx 表格 /body/tbl[${tableIndex}] 已在第 ${insertColIndex} 列前插入新列（现共 ${grid.colCount + 1} 列，原生回退）`
          : `docx 表格 /body/tbl[${tableIndex}] 已追加第 ${grid.colCount + 1} 列（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `docx 表格追加列失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function removeDocxTableColumn(
  buffer: Buffer,
  path: string
): OfficeDocxTableOutcome {
  try {
    const match = /^\/body\/tbl\[(\d+)\]\/col\[(\d+)\]$/.exec(path);
    if (!match) {
      return {
        ok: false,
        reason: `docx 表格列 remove 仅支持 /body/tbl[N]/col[M]（收到：${path || '(空)'}）`,
      };
    }
    const tableIndex = Number(match[1]);
    const colIndex = Number(match[2]);
    if (
      !Number.isInteger(tableIndex) ||
      tableIndex < 1 ||
      !Number.isInteger(colIndex) ||
      colIndex < 1
    ) {
      return { ok: false, reason: `表格/列序号非法：${path}` };
    }
    const located = locateDocxTable(buffer, tableIndex);
    if (!located.ok) return located;
    const { tableInner, tableOpen } = located;
    const rows = findDirectChildTagRanges(tableInner, 'w:tr');
    if (rows.length === 0) {
      return { ok: false, reason: 'docx 表格没有任何行' };
    }
    const grid = extractGridInfo(tableInner);
    if (!grid.ok) return grid;
    const maxCells = rows.reduce((max, rowRange) => {
      const rowXml = tableInner.slice(rowRange.start, rowRange.end);
      return Math.max(max, findRowCells(rowXml).length);
    }, 0);
    const columnCount = Math.max(grid.colCount, maxCells);
    if (colIndex > columnCount) {
      return {
        ok: false,
        reason: `找不到表格列 /body/tbl[${tableIndex}]/col[${colIndex}]（共 ${columnCount} 列）`,
      };
    }
    if (columnCount <= 1) {
      return { ok: false, reason: '不能删除表格最后一列' };
    }
    let cursor = 0;
    let newTableInner = '';
    for (const rowRange of rows) {
      newTableInner += tableInner.slice(cursor, rowRange.start);
      const rowXml = tableInner.slice(rowRange.start, rowRange.end);
      const cells = findRowCells(rowXml);
      if (colIndex > cells.length) {
        newTableInner += rowXml;
      } else {
        const cellRange = cells[colIndex - 1]!;
        const offset = rowBodyOffset(rowXml);
        newTableInner +=
          rowXml.slice(0, offset + cellRange.start) +
          rowXml.slice(offset + cellRange.end);
      }
      cursor = rowRange.end;
    }
    newTableInner += tableInner.slice(cursor);
    const gridAfterRows = extractGridInfo(newTableInner);
    if (!gridAfterRows.ok) return gridAfterRows;
    const gridCols = gridAfterRows.gridXml.match(/<w:gridCol\b[^>]*\/>/g) ?? [];
    if (colIndex <= gridCols.length) {
      const newCols = gridCols.filter((_, idx) => idx !== colIndex - 1);
      const gridOpen =
        /^<w:tblGrid\b[^>]*>/.exec(gridAfterRows.gridXml)?.[0] ?? '<w:tblGrid>';
      const newGridXml = `${gridOpen}${newCols.join('')}</w:tblGrid>`;
      newTableInner =
        newTableInner.slice(0, gridAfterRows.gridRange.start) +
        newGridXml +
        newTableInner.slice(gridAfterRows.gridRange.end);
    }
    const newDoc = rebuildDocxWithTable(
      located.docXml,
      located.body,
      located.tableRange,
      `${tableOpen}${newTableInner}</w:tbl>`
    );
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格 /body/tbl[${tableIndex}]/col[${colIndex}] 已删除（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `docx 表格删除列失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function removeDocxTableRowImpl(
  buffer: Buffer,
  path: string
): OfficeDocxTableOutcome {
  try {
    const match = /^\/body\/tbl\[(\d+)\]\/row\[(\d+)\]$/.exec(path);
    if (!match) {
      return {
        ok: false,
        reason: `docx 表格 remove 仅支持 /body/tbl[N]/row[M]（收到：${path || '(空)'}）`,
      };
    }
    const tableIndex = Number(match[1]);
    const rowIndex = Number(match[2]);
    if (
      !Number.isInteger(tableIndex) ||
      tableIndex < 1 ||
      !Number.isInteger(rowIndex) ||
      rowIndex < 1
    ) {
      return { ok: false, reason: `表格/行序号非法：${path}` };
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const docXml = zip.readText('word/document.xml');
    const body = readDocxBody(docXml);
    if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
    const tables = findDirectChildTagRanges(body.bodyXml, 'w:tbl');
    if (tableIndex > tables.length) {
      return {
        ok: false,
        reason: `找不到表格 /body/tbl[${tableIndex}]（共 ${tables.length} 个表格）`,
      };
    }
    const tableRange = tables[tableIndex - 1]!;
    const tableXml = body.bodyXml.slice(tableRange.start, tableRange.end);
    const tableOpen = /^<w:tbl\b[^>]*>/.exec(tableXml)?.[0];
    const tableClose = tableXml.lastIndexOf('</w:tbl>');
    if (!tableOpen || tableClose < 0) {
      return { ok: false, reason: '表格 XML 缺少 w:tbl 闭合标签' };
    }
    const tableInner = tableXml.slice(tableOpen.length, tableClose);
    const rows = findDirectChildTagRanges(tableInner, 'w:tr');
    if (rowIndex > rows.length) {
      return {
        ok: false,
        reason: `找不到表格行 /body/tbl[${tableIndex}]/row[${rowIndex}]（共 ${rows.length} 行）`,
      };
    }
    if (rows.length <= 1) {
      return { ok: false, reason: '不能删除表格最后一行' };
    }
    const rowRange = rows[rowIndex - 1]!;
    const newTable =
      tableOpen +
      tableInner.slice(0, rowRange.start) +
      tableInner.slice(rowRange.end) +
      '</w:tbl>';
    const newBody =
      body.bodyXml.slice(0, tableRange.start) +
      newTable +
      body.bodyXml.slice(tableRange.end);
    const newDoc =
      docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格 /body/tbl[${tableIndex}]/row[${rowIndex}] 已删除（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `docx 表格删除行失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
