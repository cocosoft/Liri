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
    let newRowXml: string;
    if (rows.length > 0) {
      const lastRow = tableInner.slice(
        rows[rows.length - 1]!.start,
        rows[rows.length - 1]!.end
      );
      newRowXml = buildRowWithValues(lastRow, values);
    } else {
      newRowXml = buildRowWithValues('<w:tr></w:tr>', values);
    }
    const newTable = `${tableOpen}${tableInner}${newRowXml}</w:tbl>`;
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
      summary: `docx 表格 /body/tbl[${tableIndex}] 已追加第 ${rows.length + 1} 行（原生回退）`,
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
