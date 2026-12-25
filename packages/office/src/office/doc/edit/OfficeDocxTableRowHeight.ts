/**
 * docx 表格行高（原生 OOXML，2026-12-25 十九批）：
 * - op=set_table_row_height path=/body/tbl[N]/row[R]
 * - props { height: number(cm), rule?: atLeast|exact }
 * - 写入/更新 w:trPr/w:trHeight（w:val=twips，w:hRule）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges } from './NativeOfficeEdit';
import { locateDocxTable, rebuildDocxWithTable } from './OfficeDocxTableEdit';
import { upsertChildInner } from './OfficeTextFormattingEdit';
import { rewriteZipEntries } from './ooxmlXml';

export type OfficeDocxTableRowHeightOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const TRPR_ORDER = [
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

export function setDocxTableRowHeight(
  buffer: Buffer,
  pathRaw: string,
  props: Record<string, unknown>
): OfficeDocxTableRowHeightOutcome {
  try {
    const heightRaw = props.height;
    const height =
      typeof heightRaw === 'number'
        ? heightRaw
        : typeof heightRaw === 'string' && heightRaw.trim() !== ''
          ? Number(heightRaw.trim())
          : NaN;
    if (!Number.isFinite(height) || height < 0.1 || height > 50) {
      return {
        ok: false,
        reason: 'height 必须是 0.1–50 的数值（cm）',
      };
    }
    let rule: 'atLeast' | 'exact' = 'atLeast';
    if (props.rule !== undefined) {
      if (props.rule !== 'atLeast' && props.rule !== 'exact') {
        return {
          ok: false,
          reason: 'rule 仅支持 atLeast / exact',
        };
      }
      rule = props.rule;
    }
    const path = pathRaw.trim();
    const match = /^\/body\/tbl\[(\d+)\]\/row\[(\d+)\]$/.exec(path);
    if (!match) {
      return {
        ok: false,
        reason: `set_table_row_height 仅支持 /body/tbl[N]/row[R]（收到：${path || '(空)'}）`,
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
    const located = locateDocxTable(buffer, tableIndex);
    if (!located.ok) return located;
    const rows = findDirectChildTagRanges(located.tableInner, 'w:tr');
    if (rowIndex > rows.length) {
      return {
        ok: false,
        reason: `找不到表格行 /body/tbl[${tableIndex}]/row[${rowIndex}]（共 ${rows.length} 行）`,
      };
    }
    const rowRange = rows[rowIndex - 1]!;
    const rowXml = located.tableInner.slice(rowRange.start, rowRange.end);
    const rowOpen = /^<w:tr\b[^>]*>/.exec(rowXml)?.[0];
    if (!rowOpen || /\/\s*>$/.test(rowOpen)) {
      return { ok: false, reason: `表格行 ${rowIndex} 为空行，无法设置行高` };
    }
    const rowCloseIndex = rowXml.lastIndexOf('</w:tr>');
    if (rowCloseIndex < 0) {
      return { ok: false, reason: '表格行缺少 w:tr 闭合标签' };
    }
    const rowInner = rowXml.slice(rowOpen.length, rowCloseIndex);
    const twips = Math.round((height * 1440) / 2.54);
    const trHeightTag = `<w:trHeight w:val="${twips}" w:hRule="${rule}"/>`;
    let newRowInner: string;
    const trPrRange = findDirectChildTagRanges(rowInner, 'w:trPr')[0];
    if (trPrRange) {
      const trPrFull = rowInner.slice(trPrRange.start, trPrRange.end);
      const trPrOpen = /^<w:trPr\b[^>]*>/.exec(trPrFull)?.[0] ?? '<w:trPr>';
      const trPrSelfClosing = /\/\s*>$/.test(trPrOpen);
      const trPrInner = trPrSelfClosing
        ? ''
        : trPrFull.slice(trPrOpen.length, trPrFull.lastIndexOf('</w:trPr>'));
      const updatedInner = upsertChildInner(
        trPrInner,
        'w:trHeight',
        trHeightTag,
        TRPR_ORDER
      );
      const openTag = trPrSelfClosing
        ? trPrOpen.replace(/\/\s*>$/, '>')
        : trPrOpen;
      newRowInner =
        rowInner.slice(0, trPrRange.start) +
        `${openTag}${updatedInner}</w:trPr>` +
        rowInner.slice(trPrRange.end);
    } else {
      const tblPrEx = findDirectChildTagRanges(rowInner, 'w:tblPrEx')[0];
      const insertAt = tblPrEx ? tblPrEx.end : 0;
      const trPrXml = `<w:trPr>${trHeightTag}</w:trPr>`;
      newRowInner =
        rowInner.slice(0, insertAt) + trPrXml + rowInner.slice(insertAt);
    }
    const newRow = rowOpen + newRowInner + rowXml.slice(rowCloseIndex);
    const newTableInner =
      located.tableInner.slice(0, rowRange.start) +
      newRow +
      located.tableInner.slice(rowRange.end);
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
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格行 /body/tbl[${tableIndex}]/row[${rowIndex}] 行高已设为 ${height}cm（${rule}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `表格行高设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
