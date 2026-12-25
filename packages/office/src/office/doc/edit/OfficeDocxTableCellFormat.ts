/**
 * docx 表格单元格样式（原生 OOXML，2026-12-25 十七批）：
 * - op=format_table_cell path=/body/tbl[N]/row[R]/cell[C]
 * - props { fill_color?: #RGB/#RRGGBB|none, vertical_alignment?: top|center|bottom,
 *   horizontal_alignment?: left|center|right, border_style?, border_color?, border_size?,
 *   margin_top?, margin_bottom?, margin_left?, margin_right?（cm） }
 * - 维护 w:tcPr 的 w:shd / w:vAlign / w:tcBorders / w:tcMar，水平对齐写入单元格直接段落的 w:jc，
 *   按 OOXML 子元素顺序插入，保留其它属性。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges } from './NativeOfficeEdit';
import {
  findRowCells,
  locateDocxTable,
  rebuildDocxWithTable,
  rowInnerOf,
} from './OfficeDocxTableEdit';
import {
  PPR_ORDER,
  removeChildTags,
  updateParagraphPPr,
  upsertChildInner,
} from './OfficeTextFormattingEdit';
import { rewriteZipEntries } from './ooxmlXml';

export type OfficeDocxTableCellFormatOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const TCPR_ORDER = [
  'w:cnfStyle',
  'w:tcW',
  'w:gridSpan',
  'w:hMerge',
  'w:vMerge',
  'w:tcBorders',
  'w:shd',
  'w:noWrap',
  'w:tcMar',
  'w:textDirection',
  'w:tcFitText',
  'w:vAlign',
  'w:hideMark',
  'w:headers',
  'w:cellIns',
  'w:cellDel',
  'w:cellMerge',
  'w:tcPrChange',
];

interface CellFormatSpec {
  fillHex?: string;
  fillRemoved?: boolean;
  verticalAlignment?: 'top' | 'center' | 'bottom';
  horizontalAlignment?: 'left' | 'center' | 'right';
  borderStyle?: 'single' | 'double' | 'dashed' | 'dotted' | 'none';
  borderColor?: string;
  borderSizeEighthPt?: number;
  cellMargins: Partial<Record<'top' | 'bottom' | 'left' | 'right', number>>;
}

function parseCellMarginCm(
  raw: unknown,
  key: string
): { ok: true; value: number } | { ok: false; reason: string } {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(value) || value < 0 || value > 10) {
    return { ok: false, reason: `${key} 必须是 0–10 的数值（cm）` };
  }
  return { ok: true, value: Math.round((value * 1440) / 2.54) };
}

function parseColorOrNone(
  raw: unknown
):
  | { ok: true; removed: boolean; value?: string }
  | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: 'fill_color 必须是 #RGB/#RRGGBB 或 none 字符串',
    };
  }
  const text = raw.trim();
  if (text.toLowerCase() === 'none') {
    return { ok: true, removed: true };
  }
  const hex = text.replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    return {
      ok: true,
      removed: false,
      value: hex
        .split('')
        .map((ch) => ch + ch)
        .join('')
        .toUpperCase(),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return { ok: true, removed: false, value: hex.toUpperCase() };
  }
  return {
    ok: false,
    reason: `fill_color 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
  };
}

function parseCellFormatSpec(
  props: Record<string, unknown>
): { ok: true; spec: CellFormatSpec } | { ok: false; reason: string } {
  const spec: CellFormatSpec = { cellMargins: {} };
  let any = false;
  if (props.fill_color !== undefined) {
    const parsed = parseColorOrNone(props.fill_color);
    if (!parsed.ok) return parsed;
    if (parsed.removed) spec.fillRemoved = true;
    else spec.fillHex = parsed.value;
    any = true;
  }
  if (props.vertical_alignment !== undefined) {
    if (typeof props.vertical_alignment !== 'string') {
      return {
        ok: false,
        reason: 'vertical_alignment 必须是 top/center/bottom 字符串',
      };
    }
    const normalized = props.vertical_alignment.trim().toLowerCase();
    if (
      normalized !== 'top' &&
      normalized !== 'center' &&
      normalized !== 'bottom'
    ) {
      return {
        ok: false,
        reason: `vertical_alignment 非法：${props.vertical_alignment}（支持 top/center/bottom）`,
      };
    }
    spec.verticalAlignment = normalized;
    any = true;
  }
  if (props.horizontal_alignment !== undefined) {
    if (typeof props.horizontal_alignment !== 'string') {
      return {
        ok: false,
        reason: 'horizontal_alignment 必须是 left/center/right 字符串',
      };
    }
    const normalized = props.horizontal_alignment.trim().toLowerCase();
    if (
      normalized !== 'left' &&
      normalized !== 'center' &&
      normalized !== 'right'
    ) {
      return {
        ok: false,
        reason: `horizontal_alignment 非法：${props.horizontal_alignment}（支持 left/center/right）`,
      };
    }
    spec.horizontalAlignment = normalized;
    any = true;
  }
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
    spec.borderStyle = normalized;
    any = true;
  }
  if (props.border_color !== undefined) {
    if (spec.borderStyle === undefined) {
      return {
        ok: false,
        reason: 'border_color 需要同时提供 border_style',
      };
    }
    const parsed = parseColorOrNone(props.border_color);
    if (!parsed.ok) return parsed;
    if (parsed.removed) {
      return {
        ok: false,
        reason: 'border_color 不支持 none，请使用 border_style=none 清除边框',
      };
    }
    spec.borderColor = parsed.value;
    any = true;
  }
  if (props.border_size !== undefined) {
    if (spec.borderStyle === undefined) {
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
    spec.borderSizeEighthPt = Math.round(value * 8);
    any = true;
  }
  const marginKeys: Array<[keyof CellFormatSpec['cellMargins'], string]> = [
    ['top', 'margin_top'],
    ['bottom', 'margin_bottom'],
    ['left', 'margin_left'],
    ['right', 'margin_right'],
  ];
  for (const [side, key] of marginKeys) {
    if (props[key] === undefined) continue;
    const parsedMargin = parseCellMarginCm(props[key], key);
    if (!parsedMargin.ok) return parsedMargin;
    spec.cellMargins[side] = parsedMargin.value;
    any = true;
  }
  if (!any) {
    return {
      ok: false,
      reason:
        'format_table_cell 至少需要提供 fill_color / vertical_alignment / horizontal_alignment / border_style / margin_top / margin_bottom / margin_left / margin_right 之一',
    };
  }
  return { ok: true, spec };
}

function applyTcPrInner(inner: string, spec: CellFormatSpec): string {
  let next = inner;
  if (spec.fillRemoved) {
    next = removeChildTags(next, 'w:shd');
  } else if (spec.fillHex !== undefined) {
    next = upsertChildInner(
      next,
      'w:shd',
      `<w:shd w:val="clear" w:color="auto" w:fill="${spec.fillHex}"/>`,
      TCPR_ORDER
    );
  }
  if (spec.verticalAlignment !== undefined) {
    next = upsertChildInner(
      next,
      'w:vAlign',
      `<w:vAlign w:val="${spec.verticalAlignment}"/>`,
      TCPR_ORDER
    );
  }
  if (spec.borderStyle !== undefined) {
    const sides = ['top', 'left', 'bottom', 'right'] as const;
    const bordersXml =
      spec.borderStyle === 'none'
        ? `<w:tcBorders>${sides
            .map((side) => `<w:${side} w:val="nil"/>`)
            .join('')}</w:tcBorders>`
        : `<w:tcBorders>${sides
            .map(
              (side) =>
                `<w:${side} w:val="${spec.borderStyle}" w:sz="${
                  spec.borderSizeEighthPt ?? 8
                }" w:space="0" w:color="${spec.borderColor ?? 'auto'}"/>`
            )
            .join('')}</w:tcBorders>`;
    next = upsertChildInner(next, 'w:tcBorders', bordersXml, TCPR_ORDER);
  }
  const marginSides = ['top', 'left', 'bottom', 'right'] as const;
  if (marginSides.some((side) => spec.cellMargins[side] !== undefined)) {
    const existingRange = findDirectChildTagRanges(next, 'w:tcMar')[0];
    let tcMarInner = '';
    if (existingRange) {
      const full = next.slice(existingRange.start, existingRange.end);
      const open = /^<w:tcMar\b[^>]*>/.exec(full)?.[0] ?? '<w:tcMar>';
      if (!/\/\s*>$/.test(open)) {
        tcMarInner = full.slice(open.length, full.lastIndexOf('</w:tcMar>'));
      }
    }
    for (const side of marginSides) {
      const twips = spec.cellMargins[side];
      if (twips === undefined) continue;
      tcMarInner = upsertChildInner(
        tcMarInner,
        `w:${side}`,
        `<w:${side} w:w="${twips}" w:type="dxa"/>`,
        ['w:top', 'w:left', 'w:bottom', 'w:right']
      );
    }
    next = upsertChildInner(
      next,
      'w:tcMar',
      `<w:tcMar>${tcMarInner}</w:tcMar>`,
      TCPR_ORDER
    );
  }
  return next;
}

function applyCellParagraphAlignment(
  cellInner: string,
  alignment: 'left' | 'center' | 'right'
): string {
  const ranges = findDirectChildTagRanges(cellInner, 'w:p');
  let next = cellInner;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const range = ranges[i]!;
    const paraXml = next.slice(range.start, range.end);
    const updated = updateParagraphPPr(paraXml, (pPrInner) =>
      upsertChildInner(
        pPrInner,
        'w:jc',
        `<w:jc w:val="${alignment}"/>`,
        PPR_ORDER
      )
    );
    next = next.slice(0, range.start) + updated + next.slice(range.end);
  }
  return next;
}

function formatCellXml(cellXml: string, spec: CellFormatSpec): string {
  const open = /^<w:tc\b[^>]*>/.exec(cellXml)?.[0];
  if (!open) return cellXml;
  const selfClosing = /\/\s*>$/.test(open);
  const closeIndex = selfClosing ? -1 : cellXml.lastIndexOf('</w:tc>');
  const inner = selfClosing ? '' : cellXml.slice(open.length, closeIndex);
  const tcPrPattern = /<w:tcPr\b[^>]*\/>|<w:tcPr\b[^>]*>[\s\S]*?<\/w:tcPr>/;
  const tcPrMatch = tcPrPattern.exec(inner);
  let newInner: string;
  if (tcPrMatch) {
    const tcPrFull = tcPrMatch[0];
    const tcPrOpen = /^<w:tcPr\b[^>]*>/.exec(tcPrFull)?.[0] ?? '<w:tcPr>';
    const tcPrSelfClosing = /\/\s*>$/.test(tcPrOpen);
    const tcPrInner = tcPrSelfClosing
      ? ''
      : tcPrFull.slice(tcPrOpen.length, tcPrFull.lastIndexOf('</w:tcPr>'));
    const updated = applyTcPrInner(tcPrInner, spec);
    const openTag = tcPrSelfClosing
      ? tcPrOpen.replace(/\/\s*>$/, '>')
      : tcPrOpen;
    const rebuilt = `${openTag}${updated}</w:tcPr>`;
    newInner =
      inner.slice(0, tcPrMatch.index) +
      rebuilt +
      inner.slice(tcPrMatch.index + tcPrFull.length);
  } else {
    const updated = applyTcPrInner('', spec);
    newInner = `<w:tcPr>${updated}</w:tcPr>${inner}`;
  }
  if (spec.horizontalAlignment !== undefined) {
    newInner = applyCellParagraphAlignment(newInner, spec.horizontalAlignment);
  }
  const newOpen = selfClosing ? open.replace(/\/\s*>$/, '>') : open;
  return `${newOpen}${newInner}</w:tc>`;
}

export function formatDocxTableCell(
  buffer: Buffer,
  pathRaw: string,
  props: Record<string, unknown>
): OfficeDocxTableCellFormatOutcome {
  try {
    const parsedSpec = parseCellFormatSpec(props);
    if (!parsedSpec.ok) return parsedSpec;
    const path = pathRaw.trim();
    const match = /^\/body\/tbl\[(\d+)\]\/row\[(\d+)\]\/cell\[(\d+)\]$/.exec(
      path
    );
    if (!match) {
      return {
        ok: false,
        reason: `format_table_cell 仅支持 /body/tbl[N]/row[R]/cell[C]（收到：${path || '(空)'}）`,
      };
    }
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
      return { ok: false, reason: `表格/行/列序号非法：${path}` };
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
      return { ok: false, reason: `表格行 ${rowIndex} 不含单元格` };
    }
    const rowCells = findRowCells(rowXml);
    if (cellIndex > rowCells.length) {
      return {
        ok: false,
        reason: `找不到单元格 /body/tbl[${tableIndex}]/row[${rowIndex}]/cell[${cellIndex}]（共 ${rowCells.length} 列）`,
      };
    }
    const rowInner = rowInnerOf(rowXml);
    const cellRange = rowCells[cellIndex - 1]!;
    const cellXml = rowInner.slice(cellRange.start, cellRange.end);
    const updatedCell = formatCellXml(cellXml, parsedSpec.spec);
    const newRowInner =
      rowInner.slice(0, cellRange.start) +
      updatedCell +
      rowInner.slice(cellRange.end);
    const rowCloseIndex = rowXml.lastIndexOf('</w:tr>');
    const newRow =
      rowXml.slice(0, rowOpen.length) +
      newRowInner +
      rowXml.slice(rowCloseIndex);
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
    const fields = Object.keys(parsedSpec.spec);
    return {
      ok: true,
      buffer: out,
      summary: `docx 表格单元格 /body/tbl[${tableIndex}]/row[${rowIndex}]/cell[${cellIndex}] 样式已更新（${fields.join(', ')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `表格单元格样式设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
