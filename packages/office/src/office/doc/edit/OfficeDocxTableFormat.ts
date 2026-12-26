/**
 * docx 表格属性（原生 OOXML，2026-12-25 二十五批）：
 * - op=format_table path=/body/tbl[N]
 * - props { alignment?: left|center|right, repeat_header?: boolean, cant_split_rows?: boolean,
 *   border_style?: single|double|dashed|dotted|none, border_color?: #RGB/#RRGGBB,
 *   border_size?: 0.25–12（磅） }
 * - 对齐写入 w:tblPr/w:jc（按 TBLPR 顺序）；首行重复写入首行 w:trPr/w:tblHeader；
 *   cant_split_rows 为所有行写入/移除 w:trPr/w:cantSplit；边框写入 w:tblPr/w:tblBorders
 *   六边（none 写 w:val="nil"）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges } from './NativeOfficeEdit';
import { locateDocxTable, rebuildDocxWithTable } from './OfficeDocxTableEdit';
import { removeChildTags, upsertChildInner } from './OfficeTextFormattingEdit';
import { rewriteZipEntries } from './ooxmlXml';

export type OfficeDocxTableFormatOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

type TableBorderStyle = 'single' | 'double' | 'dashed' | 'dotted' | 'none';

function parseTableBorderColor(
  raw: unknown
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: 'border_color 必须是 #RRGGBB 或 #RGB 字符串',
    };
  }
  const text = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    return {
      ok: true,
      value: text
        .split('')
        .map((ch) => ch + ch)
        .join('')
        .toUpperCase(),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(text)) {
    return { ok: true, value: text.toUpperCase() };
  }
  return {
    ok: false,
    reason: `border_color 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
  };
}

const TBLPR_ORDER = [
  'w:tblStyle',
  'w:tblpPr',
  'w:tblOverlap',
  'w:bidiVisual',
  'w:tblStyleRowBandSize',
  'w:tblStyleColBandSize',
  'w:tblW',
  'w:jc',
  'w:tblCellSpacing',
  'w:tblInd',
  'w:tblBorders',
  'w:shd',
  'w:tblLayout',
  'w:tblCellMar',
  'w:tblLook',
  'w:tblCaption',
  'w:tblDescription',
];

export const TRPR_ORDER = [
  'w:cnfStyle',
  'w:divId',
  'w:gridBefore',
  'w:gridAfter',
  'w:wBefore',
  'w:wAfter',
  'w:cantSplit',
  'w:trHeight',
  'w:tblHeader',
  'w:tblCellSpacing',
  'w:jc',
  'w:hidden',
  'w:ins',
  'w:del',
  'w:trPrChange',
];

function updateFirstRowHeader(
  tableInner: string,
  repeatHeader: boolean
): { ok: true; tableInner: string } | { ok: false; reason: string } {
  const rows = findDirectChildTagRanges(tableInner, 'w:tr');
  if (rows.length === 0) {
    return { ok: false, reason: 'docx 表格不包含任何行，无法设置首行重复' };
  }
  const rowRange = rows[0]!;
  const rowXml = tableInner.slice(rowRange.start, rowRange.end);
  const rowOpen = /^<w:tr\b[^>]*>/.exec(rowXml)?.[0];
  if (!rowOpen || /\/\s*>$/.test(rowOpen)) {
    return { ok: false, reason: '表格首行为空行，无法设置首行重复' };
  }
  const rowCloseIndex = rowXml.lastIndexOf('</w:tr>');
  if (rowCloseIndex < 0) {
    return { ok: false, reason: '表格首行缺少 w:tr 闭合标签' };
  }
  const rowInner = rowXml.slice(rowOpen.length, rowCloseIndex);
  const trPrRange = findDirectChildTagRanges(rowInner, 'w:trPr')[0];
  let newRowInner: string;
  if (trPrRange) {
    const trPrFull = rowInner.slice(trPrRange.start, trPrRange.end);
    const trPrOpen = /^<w:trPr\b[^>]*>/.exec(trPrFull)?.[0] ?? '<w:trPr>';
    const trPrSelfClosing = /\/\s*>$/.test(trPrOpen);
    const trPrInner = trPrSelfClosing
      ? ''
      : trPrFull.slice(trPrOpen.length, trPrFull.lastIndexOf('</w:trPr>'));
    const updatedInner = repeatHeader
      ? upsertChildInner(trPrInner, 'w:tblHeader', '<w:tblHeader/>', TRPR_ORDER)
      : removeChildTags(trPrInner, 'w:tblHeader');
    if (updatedInner === '') {
      newRowInner =
        rowInner.slice(0, trPrRange.start) + rowInner.slice(trPrRange.end);
    } else {
      const openTag = trPrSelfClosing
        ? trPrOpen.replace(/\/\s*>$/, '>')
        : trPrOpen;
      newRowInner =
        rowInner.slice(0, trPrRange.start) +
        `${openTag}${updatedInner}</w:trPr>` +
        rowInner.slice(trPrRange.end);
    }
  } else if (repeatHeader) {
    const tblPrEx = findDirectChildTagRanges(rowInner, 'w:tblPrEx')[0];
    const insertAt = tblPrEx ? tblPrEx.end : 0;
    newRowInner =
      rowInner.slice(0, insertAt) +
      '<w:trPr><w:tblHeader/></w:trPr>' +
      rowInner.slice(insertAt);
  } else {
    newRowInner = rowInner;
  }
  const newRow = rowOpen + newRowInner + rowXml.slice(rowCloseIndex);
  return {
    ok: true,
    tableInner:
      tableInner.slice(0, rowRange.start) +
      newRow +
      tableInner.slice(rowRange.end),
  };
}

function applyCantSplitRows(
  tableInner: string,
  cantSplit: boolean
): { ok: true; tableInner: string } | { ok: false; reason: string } {
  const rows = findDirectChildTagRanges(tableInner, 'w:tr');
  if (rows.length === 0) {
    return { ok: false, reason: 'docx 表格不包含任何行，无法设置行不跨页' };
  }
  let next = tableInner;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const rowRange = rows[i]!;
    const rowXml = next.slice(rowRange.start, rowRange.end);
    const rowOpen = /^<w:tr\b[^>]*>/.exec(rowXml)?.[0];
    if (!rowOpen || /\/\s*>$/.test(rowOpen)) continue;
    const rowCloseIndex = rowXml.lastIndexOf('</w:tr>');
    if (rowCloseIndex < 0) {
      return { ok: false, reason: '表格行缺少 w:tr 闭合标签' };
    }
    const rowInner = rowXml.slice(rowOpen.length, rowCloseIndex);
    const trPrRange = findDirectChildTagRanges(rowInner, 'w:trPr')[0];
    let newRowInner: string;
    if (trPrRange) {
      const trPrFull = rowInner.slice(trPrRange.start, trPrRange.end);
      const trPrOpen = /^<w:trPr\b[^>]*>/.exec(trPrFull)?.[0] ?? '<w:trPr>';
      const trPrSelfClosing = /\/\s*>$/.test(trPrOpen);
      const trPrInner = trPrSelfClosing
        ? ''
        : trPrFull.slice(trPrOpen.length, trPrFull.lastIndexOf('</w:trPr>'));
      const updatedInner = cantSplit
        ? upsertChildInner(
            trPrInner,
            'w:cantSplit',
            '<w:cantSplit/>',
            TRPR_ORDER
          )
        : removeChildTags(trPrInner, 'w:cantSplit');
      if (updatedInner === '') {
        newRowInner =
          rowInner.slice(0, trPrRange.start) + rowInner.slice(trPrRange.end);
      } else {
        const openTag = trPrSelfClosing
          ? trPrOpen.replace(/\/\s*>$/, '>')
          : trPrOpen;
        newRowInner =
          rowInner.slice(0, trPrRange.start) +
          `${openTag}${updatedInner}</w:trPr>` +
          rowInner.slice(trPrRange.end);
      }
    } else if (cantSplit) {
      const tblPrEx = findDirectChildTagRanges(rowInner, 'w:tblPrEx')[0];
      const insertAt = tblPrEx ? tblPrEx.end : 0;
      newRowInner =
        rowInner.slice(0, insertAt) +
        '<w:trPr><w:cantSplit/></w:trPr>' +
        rowInner.slice(insertAt);
    } else {
      newRowInner = rowInner;
    }
    const newRow = rowOpen + newRowInner + rowXml.slice(rowCloseIndex);
    next = next.slice(0, rowRange.start) + newRow + next.slice(rowRange.end);
  }
  return { ok: true, tableInner: next };
}

function applyTableAlignment(
  tableInner: string,
  alignment: 'left' | 'center' | 'right'
): string {
  const jcXml = `<w:jc w:val="${alignment}"/>`;
  const range = findDirectChildTagRanges(tableInner, 'w:tblPr')[0];
  if (!range) {
    return `<w:tblPr>${jcXml}</w:tblPr>` + tableInner;
  }
  const full = tableInner.slice(range.start, range.end);
  const open = /^<w:tblPr\b[^>]*>/.exec(full)?.[0] ?? '<w:tblPr>';
  const selfClosing = /\/\s*>$/.test(open);
  const inner = selfClosing
    ? ''
    : full.slice(open.length, full.lastIndexOf('</w:tblPr>'));
  const updated = upsertChildInner(inner, 'w:jc', jcXml, TBLPR_ORDER);
  const pairedOpen = selfClosing ? open.replace(/\/\s*>$/, '>') : open;
  const rebuilt = `${pairedOpen}${updated}</w:tblPr>`;
  return (
    tableInner.slice(0, range.start) + rebuilt + tableInner.slice(range.end)
  );
}

function applyTableBorders(
  tableInner: string,
  style: TableBorderStyle,
  color?: string,
  sizeEighthPt?: number
): string {
  const sides = [
    'top',
    'left',
    'bottom',
    'right',
    'insideH',
    'insideV',
  ] as const;
  const borderXml =
    style === 'none'
      ? `<w:tblBorders>${sides
          .map((side) => `<w:${side} w:val="nil"/>`)
          .join('')}</w:tblBorders>`
      : `<w:tblBorders>${sides
          .map(
            (side) =>
              `<w:${side} w:val="${style}" w:sz="${sizeEighthPt ?? 8}" w:space="0" w:color="${color ?? 'auto'}"/>`
          )
          .join('')}</w:tblBorders>`;
  const range = findDirectChildTagRanges(tableInner, 'w:tblPr')[0];
  if (!range) {
    return `<w:tblPr>${borderXml}</w:tblPr>` + tableInner;
  }
  const full = tableInner.slice(range.start, range.end);
  const open = /^<w:tblPr\b[^>]*>/.exec(full)?.[0] ?? '<w:tblPr>';
  const selfClosing = /\/\s*>$/.test(open);
  const inner = selfClosing
    ? ''
    : full.slice(open.length, full.lastIndexOf('</w:tblPr>'));
  const updated = upsertChildInner(
    inner,
    'w:tblBorders',
    borderXml,
    TBLPR_ORDER
  );
  const pairedOpen = selfClosing ? open.replace(/\/\s*>$/, '>') : open;
  const rebuilt = `${pairedOpen}${updated}</w:tblPr>`;
  return (
    tableInner.slice(0, range.start) + rebuilt + tableInner.slice(range.end)
  );
}

export function formatDocxTable(
  buffer: Buffer,
  pathRaw: string,
  props: Record<string, unknown>
): OfficeDocxTableFormatOutcome {
  try {
    let alignment: 'left' | 'center' | 'right' | undefined;
    if (props.alignment !== undefined) {
      if (typeof props.alignment !== 'string') {
        return {
          ok: false,
          reason: 'alignment 必须是 left/center/right 字符串',
        };
      }
      const normalized = props.alignment.trim().toLowerCase();
      if (
        normalized !== 'left' &&
        normalized !== 'center' &&
        normalized !== 'right'
      ) {
        return {
          ok: false,
          reason: `alignment 非法：${props.alignment}（支持 left/center/right）`,
        };
      }
      alignment = normalized;
    }
    let repeatHeader: boolean | undefined;
    if (props.repeat_header !== undefined) {
      if (typeof props.repeat_header !== 'boolean') {
        return { ok: false, reason: 'repeat_header 必须是布尔值' };
      }
      repeatHeader = props.repeat_header;
    }
    let cantSplitRows: boolean | undefined;
    if (props.cant_split_rows !== undefined) {
      if (typeof props.cant_split_rows !== 'boolean') {
        return { ok: false, reason: 'cant_split_rows 必须是布尔值' };
      }
      cantSplitRows = props.cant_split_rows;
    }
    let borderStyle: TableBorderStyle | undefined;
    if (props.border_style !== undefined) {
      if (typeof props.border_style !== 'string') {
        return {
          ok: false,
          reason: 'border_style 必须是 single/double/dashed/dotted/none 字符串',
        };
      }
      const normalized = props.border_style.trim().toLowerCase();
      if (
        normalized !== 'single' &&
        normalized !== 'double' &&
        normalized !== 'dashed' &&
        normalized !== 'dotted' &&
        normalized !== 'none'
      ) {
        return {
          ok: false,
          reason: `border_style 非法：${props.border_style}（支持 single/double/dashed/dotted/none）`,
        };
      }
      borderStyle = normalized;
    }
    let borderColor: string | undefined;
    if (props.border_color !== undefined) {
      if (borderStyle === undefined) {
        return {
          ok: false,
          reason: 'border_color 需要同时提供 border_style',
        };
      }
      const parsed = parseTableBorderColor(props.border_color);
      if (!parsed.ok) return parsed;
      borderColor = parsed.value;
    }
    let borderSizeEighthPt: number | undefined;
    if (props.border_size !== undefined) {
      if (borderStyle === undefined) {
        return {
          ok: false,
          reason: 'border_size 需要同时提供 border_style',
        };
      }
      const raw = props.border_size;
      const value =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && raw.trim() !== ''
            ? Number(raw.trim())
            : NaN;
      if (!Number.isFinite(value) || value < 0.25 || value > 12) {
        return {
          ok: false,
          reason: 'border_size 必须是 0.25–12 的数值（磅）',
        };
      }
      borderSizeEighthPt = Math.round(value * 8);
    }
    if (
      alignment === undefined &&
      repeatHeader === undefined &&
      cantSplitRows === undefined &&
      borderStyle === undefined
    ) {
      return {
        ok: false,
        reason:
          'format_table 至少需要提供 alignment / repeat_header / cant_split_rows / border_style 之一',
      };
    }
    const path = pathRaw.trim();
    const match = /^\/body\/tbl\[(\d+)\]$/.exec(path);
    if (!match) {
      return {
        ok: false,
        reason: `format_table 仅支持 /body/tbl[N]（收到：${path || '(空)'}）`,
      };
    }
    const tableIndex = Number(match[1]);
    if (!Number.isInteger(tableIndex) || tableIndex < 1) {
      return { ok: false, reason: `表格序号非法：${path}` };
    }
    const located = locateDocxTable(buffer, tableIndex);
    if (!located.ok) return located;
    let newTableInner = located.tableInner;
    if (repeatHeader !== undefined) {
      const updatedRow = updateFirstRowHeader(newTableInner, repeatHeader);
      if (!updatedRow.ok) return updatedRow;
      newTableInner = updatedRow.tableInner;
    }
    if (cantSplitRows !== undefined) {
      const updatedRows = applyCantSplitRows(newTableInner, cantSplitRows);
      if (!updatedRows.ok) return updatedRows;
      newTableInner = updatedRows.tableInner;
    }
    if (alignment !== undefined) {
      newTableInner = applyTableAlignment(newTableInner, alignment);
    }
    if (borderStyle !== undefined) {
      newTableInner = applyTableBorders(
        newTableInner,
        borderStyle,
        borderColor,
        borderSizeEighthPt
      );
    }
    const newTableXml = located.tableOpen + newTableInner + '</w:tbl>';
    const newDoc = rebuildDocxWithTable(
      located.docXml,
      located.body,
      located.tableRange,
      newTableXml
    );
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    const changes: string[] = [];
    if (alignment !== undefined) changes.push(`对齐 ${alignment}`);
    if (repeatHeader !== undefined) {
      changes.push(repeatHeader ? '首行重复' : '取消首行重复');
    }
    if (cantSplitRows !== undefined) {
      changes.push(cantSplitRows ? '行不跨页' : '允许行跨页');
    }
    if (borderStyle !== undefined) {
      changes.push(
        borderStyle === 'none' ? '清除表格边框' : `表格边框 ${borderStyle}`
      );
    }
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格 /body/tbl[${tableIndex}] 属性已更新（${changes.join('、')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置表格属性失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
