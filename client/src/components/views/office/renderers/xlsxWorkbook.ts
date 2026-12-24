/**
 * xlsxWorkbook — 把 SheetJS 工作簿转换为可序列化的表格预览模型
 * 供 XlsxRenderer 渲染（sheet 切换/合并单元格/列宽/行高/公式/截断提示）。
 */

import * as XLSX from "xlsx";
import { strFromU8, unzipSync } from "fflate";
import {
  extractXlsxFreezePanes,
  extractXlsxSheetLayoutDefaults,
  extractXlsxSheetStyles,
  resolveXlsxNumFmtColor,
  type XlsxBorderSides,
  type XlsxCellStyle,
  type XlsxFreezePane,
  type XlsxSheetLayoutDefaults,
  type XlsxSheetStyleContext,
} from "./xlsxStyles";
import {
  findMatchRanges,
  type SearchMatchOptions,
} from "../../../ChatArea/pdfSearch";
import {
  computeXlsxConditionalFormats,
  extractXlsxConditionalFormats,
  type XlsxCfBlock,
} from "./xlsxConditionalFormat";
import {
  extractXlsxSheetAnnotations,
  type XlsxAutoFilter,
  type XlsxPrintSetup,
  type XlsxSheetAnnotations,
} from "./xlsxAnnotations";
import {
  extractXlsxRichText,
  type XlsxRichTextBook,
  type XlsxRichTextRun,
} from "./xlsxRichText";
import {
  extractXlsxSheetMedia,
  type XlsxSheetChart,
  type XlsxSheetImage,
  type XlsxSheetMedia,
  type XlsxSheetShape,
} from "./xlsxMedia";
import { evaluateXlsxMissingFormulas } from "./xlsxFormula";

/** 单 sheet 最大渲染行列（安全上限；渲染层对大表按视口虚拟滚动） */
export const XLSX_MAX_ROWS = 2000;
export const XLSX_MAX_COLS = 120;
/** 缺少 sheetFormatPr 默认行高时的估算行高（px，与单行单元格实际渲染高度一致） */
export const XLSX_FALLBACK_ROW_HEIGHT = 25;

export interface XlsxCellData extends XlsxCellStyle {
  /** 格式化后的展示文本（XLSX.utils.format_cell） */
  text: string;
  /** 原始公式（带前导 =），无公式时缺省 */
  formula?: string;
  /** 数值单元格（用于右对齐） */
  numeric?: boolean;
  /** 数值单元格的原始数值（用于选区求和/平均值） */
  value?: number;
  /** 合并单元格跨度（仅合并起点有值） */
  rowSpan?: number;
  colSpan?: number;
  /** 纯色填充背景（#RRGGBB，来自 SheetJS cell.s；无填充缺省） */
  fill?: string;
  /** 条件格式数据条（宽度比例 0–1、可选左起点 startRatio 与颜色；正负混合时以 0 为轴） */
  dataBar?: { ratio: number; color: string; startRatio?: number };
  /** 条件格式图标集符号 */
  icon?: string;
  /** 超链接（外部地址或内部位置） */
  hyperlink?: { href?: string; location?: string; tooltip?: string };
  /** 批注文本 */
  comment?: string;
  /** 共享字符串富文本分段（仅含格式的富文本单元格存在） */
  richText?: XlsxRichTextRun[];
}

export interface XlsxSheetModel {
  name: string;
  /** 是否隐藏工作表（workbook.xml sheet state="hidden"/"veryHidden"） */
  hidden?: boolean;
  /** 工作表关闭网格线（sheetView showGridLines="0"） */
  showGridLines?: boolean;
  /** 冻结的顶部行数（0 = 不冻结） */
  freezeRows?: number;
  /** 冻结的左侧列数（0 = 不冻结） */
  freezeCols?: number;
  /** 自动筛选区域与条件（只读展示） */
  autoFilter?: XlsxAutoFilter;
  /** 各展示行的分组层级（outlineLevel，0 表示未分组） */
  rowOutlineLevels?: number[];
  /** 各展示列的分组层级（outlineLevel，0 表示未分组） */
  colOutlineLevels?: number[];
  /** 打印区域与页面设置（只读提示） */
  printSetup?: XlsxPrintSetup;
  /** 展示范围起始（原 sheet 的行列坐标，0-based） */
  startRow: number;
  startCol: number;
  rowCount: number;
  colCount: number;
  /** 相对展示范围的单元格字典，key = `${r}:${c}` */
  cells: Record<string, XlsxCellData>;
  /** 被合并覆盖的单元格（渲染时跳过） */
  covered: string[];
  /** 各展示列宽度（px），长度 = colCount */
  colWidths: number[];
  /** 各展示行高度（px），无自定义行高时为空数组 */
  rowHeights: number[];
  /** 各展示行是否为显式自定义行高（false 表示自动行高，可随换行内容增高） */
  customRowHeights: boolean[];
  /** 工作表默认行高（px，来自 sheetFormatPr） */
  defaultRowHeight?: number;
  /** 工作表默认列宽（px，来自 sheetFormatPr） */
  defaultColWidth?: number;
  /** 各展示列是否隐藏，长度 = colCount */
  hiddenCols: boolean[];
  /** 各展示行是否隐藏，长度 = rowCount */
  hiddenRows: boolean[];
  /** 无缓存计算结果的公式数量（预览不重算，仅用于公式栏告警） */
  formulaWithoutResultCount: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
  /** 内嵌浮动图片（drawing 锚点 + xl/media） */
  images?: XlsxSheetImage[];
  /** 内嵌图表（常用类型轻量 SVG，复杂类型含 unsupportedKind 占位） */
  charts?: XlsxSheetChart[];
  /** 内嵌形状（预设几何 + 填充/线条/文本；复杂几何置 unsupported） */
  shapes?: XlsxSheetShape[];
}

type SheetWithMeta = XLSX.WorkSheet & {
  "!ref"?: string;
  "!merges"?: XLSX.Range[];
  "!cols"?: XLSX.ColInfo[];
  "!rows"?: XLSX.RowInfo[];
};

/** 0-based 列号 → Excel 列标（0=A, 25=Z, 26=AA） */
export function columnLabel(index: number): string {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

/** Excel 字符列宽 → 像素（对齐 DSH/FortuneSheet：`width * 7 + 5`，小于 1 字符按 12px 估算） */
function toColumnPixels(width: number): number {
  return Math.floor(width < 1 ? width * 12 : width * 7 + 5);
}

function clampColWidth(px: number): number {
  // Excel 列宽上限 255 字符（≈1790px）；不按 420px 截断，否则宽列被压窄导致换行/裁字
  return Math.min(1800, Math.max(16, px));
}

function resolveColWidth(
  col: XLSX.ColInfo | undefined,
  defaultWidth?: number,
): number {
  if (!col) return defaultWidth ?? 96;
  const chars =
    typeof col.width === "number" && col.width > 0
      ? col.width
      : typeof col.wch === "number" && col.wch > 0
        ? col.wch
        : null;
  if (chars !== null) {
    return clampColWidth(toColumnPixels(chars));
  }
  if (typeof col.wpx === "number" && col.wpx > 0) {
    return clampColWidth(Math.round(col.wpx));
  }
  return defaultWidth ?? 96;
}

/** 解析纯色填充背景（SheetJS cellStyles 仅携带填充图案信息，取 solid 的 fgColor/bgColor） */
function resolveCellFill(cell: XLSX.CellObject): string | undefined {
  const fill = cell.s as
    | {
        patternType?: string;
        fgColor?: { rgb?: string };
        bgColor?: { rgb?: string };
      }
    | undefined;
  if (!fill || fill.patternType !== "solid") return undefined;
  const rgb = fill.fgColor?.rgb ?? fill.bgColor?.rgb;
  if (!rgb || !/^[0-9a-fA-F]{6}$/.test(rgb)) return undefined;
  return `#${rgb}`;
}

function resolveRowHeight(row: XLSX.RowInfo | undefined): number | null {
  if (!row) return null;
  // SheetJS CE 的 `hpx` 由 `pt2px(hpt)` 得到，但其内部 PPI/96 换算实际等于 hpt 本身
  // （真实文件中 hpx === hpt，并非像素值），因此必须以 hpt（磅）为准换算为像素；
  // 仅当缺少 hpt 时才退回 hpx（供手工构造的模型使用）。
  if (typeof row.hpt === "number" && row.hpt > 0) {
    return Math.min(600, Math.max(12, Math.round(row.hpt * (96 / 72))));
  }
  if (typeof row.hpx === "number" && row.hpx > 0) {
    return Math.min(600, Math.max(12, Math.round(row.hpx)));
  }
  return null;
}

/** 样式来源：旧式「地址 → 样式」表，或带行/列默认样式继承的上下文 */
export type XlsxStyleSource =
  | Map<string, XlsxCellStyle>
  | XlsxSheetStyleContext;

function styleAt(
  styles: XlsxStyleSource | undefined,
  addr: string,
  row: number,
  col: number,
): XlsxCellStyle | undefined {
  if (!styles) return undefined;
  if (styles instanceof Map) return styles.get(addr);
  return (
    styles.cells.get(addr) ??
    styles.rowStyles.get(row) ??
    styles.colStyles.get(col)
  );
}

/** 把单个工作表转换为预览模型（限定行列上限） */
export function buildSheetModel(
  name: string,
  sheet: XLSX.WorkSheet,
  styles?: XlsxStyleSource,
  layout?: XlsxSheetLayoutDefaults,
  conditionalFormats?: readonly XlsxCfBlock[],
  annotations?: XlsxSheetAnnotations,
  richTextRuns?: Map<number, XlsxRichTextRun[]>,
  richTextCells?: Map<string, number>,
): XlsxSheetModel {
  const meta = sheet as SheetWithMeta;
  const defaultRowHeightPx =
    layout?.defaultRowHeightPt !== undefined
      ? Math.min(
          200,
          Math.max(16, Math.round(layout.defaultRowHeightPt * (96 / 72))),
        )
      : undefined;
  const defaultColWidthPx =
    layout?.defaultColWidthChars !== undefined
      ? clampColWidth(toColumnPixels(layout.defaultColWidthChars))
      : undefined;
  const ref = meta["!ref"];
  if (!ref) {
    return {
      name,
      startRow: 0,
      startCol: 0,
      rowCount: 0,
      colCount: 0,
      cells: {},
      covered: [],
      colWidths: [],
      rowHeights: [],
      customRowHeights: [],
      ...(defaultRowHeightPx !== undefined
        ? { defaultRowHeight: defaultRowHeightPx }
        : {}),
      ...(defaultColWidthPx !== undefined
        ? { defaultColWidth: defaultColWidthPx }
        : {}),
      hiddenCols: [],
      hiddenRows: [],
      formulaWithoutResultCount: 0,
      truncatedRows: false,
      truncatedCols: false,
    };
  }

  const range = XLSX.utils.decode_range(ref);
  const totalRows = range.e.r - range.s.r + 1;
  const totalCols = range.e.c - range.s.c + 1;
  const rowCount = Math.min(totalRows, XLSX_MAX_ROWS);
  const colCount = Math.min(totalCols, XLSX_MAX_COLS);
  const startRow = range.s.r;
  const startCol = range.s.c;

  const cells: Record<string, XlsxCellData> = {};
  let formulaWithoutResultCount = 0;
  /** 合并样式并剥离内部 numFmt；数字格式颜色段（[Red] 等）按值正负解析为文本色 */
  const applyCellStyle = (
    target: XlsxCellData,
    cellStyle: XlsxCellStyle | undefined,
    rawValue: number | string | undefined,
  ): void => {
    if (!cellStyle) return;
    const { numFmt, ...visual } = cellStyle;
    Object.assign(target, visual);
    const formatColor = resolveXlsxNumFmtColor(numFmt, rawValue);
    if (formatColor) target.color = formatColor;
  };
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      const addr = XLSX.utils.encode_cell({ r: startRow + r, c: startCol + c });
      const cell = (sheet[addr] ?? undefined) as XLSX.CellObject | undefined;
      const style = styleAt(styles, addr, startRow + r, startCol + c);
      const fill = cell ? resolveCellFill(cell) : undefined;
      if (!cell && !style) continue;
      const hasContent =
        cell !== undefined && (cell.v !== undefined || cell.f !== undefined);
      if (!cell || !hasContent) {
        // 空白但带样式（边框/填充/对齐）的单元格同样要渲染，否则表格出现样式空洞
        if (!style && !fill) continue;
        const data: XlsxCellData = { text: "" };
        if (fill) data.fill = fill;
        applyCellStyle(data, style, undefined);
        cells[`${r}:${c}`] = data;
        continue;
      }
      const formatted = XLSX.utils.format_cell(cell);
      const text = formatted ?? (cell.v == null ? "" : String(cell.v));
      const formula = cell.f
        ? cell.f.startsWith("=")
          ? cell.f
          : `=${cell.f}`
        : undefined;
      if (text === "" && !formula && !style && !fill) continue;
      const data: XlsxCellData = { text };
      const sharedIndex =
        richTextCells?.get(addr.toUpperCase()) ??
        (cell.t === "s" && typeof cell.v === "number" ? cell.v : undefined);
      const richRuns =
        typeof sharedIndex === "number"
          ? richTextRuns?.get(sharedIndex)
          : undefined;
      if (richRuns && richRuns.length > 0) {
        data.richText = richRuns;
        data.text = richRuns.map((run) => run.text).join("");
      }
      if (formula) {
        data.formula = formula;
        // SheetJS 对无缓存结果的公式返回 t="z"/空缓存；可计算的已由求值器回填，剩余无法求值的提示用户
        if (cell.t === "z" || cell.v === undefined || cell.v === null) {
          formulaWithoutResultCount += 1;
        }
      }
      if (cell.t === "n") {
        data.numeric = true;
        if (typeof cell.v === "number" && Number.isFinite(cell.v)) {
          data.value = cell.v;
        }
      }
      if (fill) data.fill = fill;
      applyCellStyle(
        data,
        style,
        typeof cell.v === "number" || typeof cell.v === "string"
          ? cell.v
          : undefined,
      );
      cells[`${r}:${c}`] = data;
    }
  }

  if (conditionalFormats && conditionalFormats.length > 0) {
    const getCellText = (absR: number, absC: number): string => {
      const cell = sheet[
        XLSX.utils.encode_cell({ r: absR, c: absC })
      ] as XLSX.CellObject | undefined;
      if (!cell) return "";
      const formatted = XLSX.utils.format_cell(cell);
      return formatted ?? (cell.v == null ? "" : String(cell.v));
    };
    const getCellValue = (absR: number, absC: number): number | undefined => {
      const cell = sheet[
        XLSX.utils.encode_cell({ r: absR, c: absC })
      ] as XLSX.CellObject | undefined;
      return cell &&
        cell.t === "n" &&
        typeof cell.v === "number" &&
        Number.isFinite(cell.v)
        ? cell.v
        : undefined;
    };
    const overlays = computeXlsxConditionalFormats(
      conditionalFormats,
      getCellText,
      getCellValue,
      { startRow, startCol, rowCount, colCount },
    );
    for (const [key, overlay] of overlays) {
      let data = cells[key];
      if (!data) {
        if (
          !overlay.fill &&
          !overlay.color &&
          !overlay.bold &&
          !overlay.italic &&
          !overlay.underline &&
          !overlay.strike &&
          !overlay.dataBar &&
          !overlay.icon
        ) {
          continue;
        }
        data = { text: "" };
        cells[key] = data;
      }
      if (overlay.fill) data.fill = overlay.fill;
      if (overlay.color) data.color = overlay.color;
      if (overlay.bold) data.bold = true;
      if (overlay.italic) data.italic = true;
      if (overlay.underline) data.underline = true;
      if (overlay.strike) data.strike = true;
      if (overlay.dataBar) data.dataBar = overlay.dataBar;
      if (overlay.icon) data.icon = overlay.icon;
    }
  }

  if (annotations) {
    const resolveKey = (ref: string): string | null => {
      const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
      if (!match) return null;
      let col = 0;
      for (const ch of match[1]!.toUpperCase()) {
        col = col * 26 + (ch.charCodeAt(0) - 64);
      }
      const relR = Number(match[2]) - 1 - startRow;
      const relC = col - 1 - startCol;
      if (
        relR < 0 ||
        relC < 0 ||
        relR >= rowCount ||
        relC >= colCount
      ) {
        return null;
      }
      return `${relR}:${relC}`;
    };
    for (const [ref, link] of annotations.hyperlinks) {
      const key = resolveKey(ref);
      if (!key) continue;
      const data = cells[key] ?? { text: "" };
      data.hyperlink = link;
      cells[key] = data;
    }
    for (const [ref, comment] of annotations.comments) {
      const key = resolveKey(ref);
      if (!key) continue;
      const data = cells[key] ?? { text: "" };
      data.comment = comment.author
        ? `${comment.author}: ${comment.text}`
        : comment.text;
      cells[key] = data;
    }
  }

  const covered: string[] = [];
  for (const merge of meta["!merges"] ?? []) {
    const relR = merge.s.r - startRow;
    const relC = merge.s.c - startCol;
    if (relR < 0 || relC < 0 || relR >= rowCount || relC >= colCount) {
      continue;
    }
    const endR = Math.min(merge.e.r, startRow + rowCount - 1);
    const endC = Math.min(merge.e.c, startCol + colCount - 1);
    const rowSpan = endR - merge.s.r + 1;
    const colSpan = endC - merge.s.c + 1;
    if (rowSpan <= 1 && colSpan <= 1) continue;
    const originKey = `${relR}:${relC}`;
    const origin = cells[originKey] ?? { text: "" };
    // 合并区域外框边框补齐：Excel 的框线可能分散在边缘单元格（底边在最后一行、右边在最后一列），
    // 覆盖单元格删除前先按上/下/左/右边缘收集，避免合并后框线缺口。
    const border: XlsxBorderSides = { ...(origin.border ?? {}) };
    const pickSide = (side: keyof XlsxBorderSides, keys: string[]): void => {
      if (border[side]) return;
      for (const key of keys) {
        const sideBorder = cells[key]?.border?.[side];
        if (sideBorder) {
          border[side] = sideBorder;
          return;
        }
      }
    };
    const topKeys: string[] = [];
    const bottomKeys: string[] = [];
    const leftKeys: string[] = [];
    const rightKeys: string[] = [];
    for (let c = relC; c < relC + colSpan; c++) {
      topKeys.push(`${relR}:${c}`);
      bottomKeys.push(`${relR + rowSpan - 1}:${c}`);
    }
    for (let r = relR; r < relR + rowSpan; r++) {
      leftKeys.push(`${r}:${relC}`);
      rightKeys.push(`${r}:${relC + colSpan - 1}`);
    }
    pickSide("top", topKeys);
    pickSide("bottom", bottomKeys);
    pickSide("left", leftKeys);
    pickSide("right", rightKeys);
    if (Object.keys(border).length > 0) origin.border = border;
    origin.rowSpan = rowSpan;
    origin.colSpan = colSpan;
    cells[originKey] = origin;
    for (let r = relR; r < relR + rowSpan; r++) {
      for (let c = relC; c < relC + colSpan; c++) {
        if (r === relR && c === relC) continue;
        covered.push(`${r}:${c}`);
        delete cells[`${r}:${c}`];
      }
    }
  }

  const colsMeta = meta["!cols"] ?? [];
  const colWidths = Array.from({ length: colCount }, (_, c) =>
    resolveColWidth(colsMeta[startCol + c], defaultColWidthPx),
  );

  const rowsMeta = meta["!rows"] ?? [];
  const rowHeightValues = Array.from({ length: rowCount }, (_, r) =>
    resolveRowHeight(rowsMeta[startRow + r]),
  );
  const fallbackRowHeight = defaultRowHeightPx ?? XLSX_FALLBACK_ROW_HEIGHT;
  // SheetJS 对带 ht 的自动行高也会给出 hpx；仅 raw XML 显式 customHeight 才视为固定行高，
  // 否则自动行高会按内容撑开（否则真实业务表的换行文本被裁掉）
  const explicitCustomRows = annotations?.customRowHeights;
  const customRowHeights = rowHeightValues.map(
    (h, r) =>
      h !== null &&
      (explicitCustomRows ? explicitCustomRows.has(startRow + r) : true),
  );
  const rowHeights = rowHeightValues.some((h) => h !== null)
    ? rowHeightValues.map((h) => h ?? fallbackRowHeight)
    : [];
  const hiddenCols = Array.from({ length: colCount }, (_, c) =>
    Boolean(colsMeta[startCol + c]?.hidden),
  );
  const hiddenRows = Array.from({ length: rowCount }, (_, r) =>
    Boolean(rowsMeta[startRow + r]?.hidden),
  );
  const rowOutlineLevels = Array.from(
    { length: rowCount },
    (_, r) => annotations?.outline?.rows.get(startRow + r) ?? 0,
  );
  const hasRowOutline = rowOutlineLevels.some((level) => level > 0);
  const colOutlineLevels = Array.from(
    { length: colCount },
    (_, c) => annotations?.outline?.cols.get(startCol + c) ?? 0,
  );
  const hasColOutline = colOutlineLevels.some((level) => level > 0);

  return {
    name,
    startRow,
    startCol,
    rowCount,
    colCount,
    cells,
    covered,
    colWidths,
    rowHeights,
    customRowHeights,
    ...(defaultRowHeightPx !== undefined
      ? { defaultRowHeight: defaultRowHeightPx }
      : {}),
    ...(defaultColWidthPx !== undefined
      ? { defaultColWidth: defaultColWidthPx }
      : {}),
    hiddenCols,
    hiddenRows,
    formulaWithoutResultCount,
    ...(annotations?.showGridLines === false ? { showGridLines: false } : {}),
    ...(annotations?.autoFilter ? { autoFilter: annotations.autoFilter } : {}),
    ...(hasRowOutline ? { rowOutlineLevels } : {}),
    ...(hasColOutline ? { colOutlineLevels } : {}),
    ...(annotations?.printSetup
      ? { printSetup: annotations.printSetup }
      : {}),
    truncatedRows: totalRows > rowCount,
    truncatedCols: totalCols > colCount,
  };
}

/** 预览不显示的 xlsx 对象（仅用于对用户给出如实提示） */
export interface XlsxUnsupportedFeatures {
  charts: boolean;
  images: boolean;
  shapes: boolean;
  conditionalFormatting: boolean;
}

const XLSX_XML_GROUP_SHAPE = /<(?:\w+:)?grpSp[\s/>]/i;
const XLSX_SUPPORTED_CF_RULE_TYPES = new Set([
  "cellIs",
  "expression",
  "containsText",
  "notContainsText",
  "beginsWith",
  "endsWith",
  "containsBlanks",
  "notContainsBlanks",
  "duplicateValues",
  "uniqueValues",
  "top10",
  "aboveAverage",
  "colorScale",
  "dataBar",
  "iconSet",
]);

/**
 * 扫描 xlsx 压缩包，检测预览无法完整呈现的对象：
 * 复杂图表（不支持的类型/组合图表）、EMF/WMF 等无法直接显示的图片、
 * 复杂形状（组合形状/自定义几何）、条件格式（sheet 中的 conditionalFormatting）。
 * 已能内嵌渲染的常用图表、图片与预设形状不计入；非 zip / 损坏文件返回全 false。
 */
export function detectXlsxUnsupportedFeatures(
  data: ArrayBuffer | Uint8Array,
  mediaMap?: Map<string, XlsxSheetMedia>,
): XlsxUnsupportedFeatures {
  const features: XlsxUnsupportedFeatures = {
    charts: false,
    images: false,
    shapes: false,
    conditionalFormatting: false,
  };
  try {
    const media = mediaMap ?? extractXlsxSheetMedia(data);
    for (const sheetMedia of media.values()) {
      if (sheetMedia.charts.some((chart) => chart.unsupportedKind !== undefined)) {
        features.charts = true;
      }
      if (
        sheetMedia.images.some((image) => image.unsupportedFormat !== undefined)
      ) {
        features.images = true;
      }
      if (sheetMedia.shapes.some((shape) => shape.unsupported)) {
        features.shapes = true;
      }
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          /^xl\/drawings\/drawing\d+\.xml$/.test(name) ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
        );
      },
    });
    for (const [name, content] of Object.entries(extracted)) {
      const lower = name.toLowerCase();
      if (lower.startsWith("xl/drawings/")) {
        if (XLSX_XML_GROUP_SHAPE.test(strFromU8(content))) {
          features.shapes = true;
        }
      } else if (lower.startsWith("xl/worksheets/")) {
        const sheetXml = strFromU8(content);
        if (/<conditionalFormatting\b/.test(sheetXml)) {
          for (const match of sheetXml.matchAll(
            /<cfRule\b[^>]*\btype="([^"]+)"/g,
          )) {
            if (!XLSX_SUPPORTED_CF_RULE_TYPES.has(match[1] ?? "")) {
              features.conditionalFormatting = true;
              break;
            }
          }
        }
      }
    }
  } catch {
    // @ignore-catch — 损坏/非 zip 文件不产生功能提示
  }
  return features;
}

/** 工作簿矩形区域总单元格上限（对齐 dsh excel.maxCells） */
export const XLSX_MAX_CELLS = 250_000;

export type XlsxParseErrorKind = "too-large" | "too-many-cells" | "timeout";

export class XlsxParseError extends Error {
  readonly kind: XlsxParseErrorKind;
  constructor(kind: XlsxParseErrorKind, message: string) {
    super(message);
    this.name = "XlsxParseError";
    this.kind = kind;
  }
}

/** 统计工作簿所有工作表的矩形区域总单元格数（含空单元格） */
export function countXlsxWorkbookCells(workbook: XLSX.WorkBook): number {
  let total = 0;
  for (const name of workbook.SheetNames) {
    const ref = workbook.Sheets[name]?.["!ref"];
    if (!ref) continue;
    const range = XLSX.utils.decode_range(ref);
    total += (range.e.r - range.s.r + 1) * (range.e.c - range.s.c + 1);
  }
  return total;
}

/** 校验单元格总数上限，超出抛 XlsxParseError("too-many-cells") */
export function assertXlsxCellLimit(workbook: XLSX.WorkBook): void {
  if (countXlsxWorkbookCells(workbook) > XLSX_MAX_CELLS) {
    throw new XlsxParseError(
      "too-many-cells",
      `Workbook exceeds ${XLSX_MAX_CELLS} cells`,
    );
  }
}

function readXlsxWorkbook(data: ArrayBuffer | Uint8Array): XLSX.WorkBook {
  // cellStyles 必须开启，否则 SheetJS 不解析 !cols / !rows（列宽、行高、隐藏行列全部丢失）
  const workbook = XLSX.read(data, { type: "array", cellStyles: true });
  assertXlsxCellLimit(workbook);
  // 无缓存结果的公式先按常用函数子集求值并写回，无法求值的保留给后续告警
  evaluateXlsxMissingFormulas(workbook);
  return workbook;
}

interface WorkbookSheetVisibility {
  name?: string;
  Hidden?: number | string;
}

interface WorkbookWithVisibility {
  Workbook?: { Sheets?: WorkbookSheetVisibility[] };
}

function buildSheets(
  workbook: XLSX.WorkBook,
  stylesBySheet?: Map<string, XlsxSheetStyleContext>,
  freezesBySheet?: Map<string, XlsxFreezePane>,
  layoutsBySheet?: Map<string, XlsxSheetLayoutDefaults>,
  conditionalsBySheet?: Map<string, XlsxCfBlock[]>,
  annotationsBySheet?: Map<string, XlsxSheetAnnotations>,
  richTextBook?: XlsxRichTextBook,
  mediaBySheet?: Map<string, XlsxSheetMedia>,
): XlsxSheetModel[] {
  const metaSheets =
    (workbook as XLSX.WorkBook & WorkbookWithVisibility).Workbook?.Sheets ?? [];
  return workbook.SheetNames.map((name, index) => {
    const sheet = workbook.Sheets[name];
    const base = buildSheetModel(
      name,
      sheet ?? {},
      stylesBySheet?.get(name),
      layoutsBySheet?.get(name),
      conditionalsBySheet?.get(name),
      annotationsBySheet?.get(name),
      richTextBook?.runs,
      richTextBook?.sheetCells.get(name),
    );
    const meta =
      metaSheets.find((item) => item.name === name) ?? metaSheets[index];
    const freeze = freezesBySheet?.get(name);
    const media = mediaBySheet?.get(name);
    const model: XlsxSheetModel = {
      ...base,
      ...(Number(meta?.Hidden ?? 0) > 0 ? { hidden: true } : {}),
      ...(freeze
        ? {
            freezeRows: Math.min(freeze.rows, base.rowCount),
            freezeCols: Math.min(freeze.cols, base.colCount),
          }
        : {}),
      ...(media && media.images.length > 0 ? { images: media.images } : {}),
      ...(media && media.charts.length > 0 ? { charts: media.charts } : {}),
      ...(media && media.shapes.length > 0 ? { shapes: media.shapes } : {}),
    };
    return model;
  });
}

/** 解析 xlsx 二进制为所有 sheet 的预览模型（含单元格总数上限校验） */
export function parseXlsxWorkbook(
  data: ArrayBuffer | Uint8Array,
): XlsxSheetModel[] {
  const workbook = readXlsxWorkbook(data);
  const media = extractXlsxSheetMedia(data);
  return buildSheets(
    workbook,
    extractXlsxSheetStyles(data),
    extractXlsxFreezePanes(data),
    extractXlsxSheetLayoutDefaults(data),
    extractXlsxConditionalFormats(data),
    extractXlsxSheetAnnotations(data),
    extractXlsxRichText(data),
    media,
  );
}

export interface XlsxWorkbookBundle {
  sheets: XlsxSheetModel[];
  unsupported: XlsxUnsupportedFeatures;
}

/** 解析工作簿并同时检测预览不显示的对象（供 Worker / 预览加载使用） */
export function parseXlsxWorkbookBundle(
  data: ArrayBuffer | Uint8Array,
): XlsxWorkbookBundle {
  const workbook = readXlsxWorkbook(data);
  const media = extractXlsxSheetMedia(data);
  return {
    sheets: buildSheets(
      workbook,
      extractXlsxSheetStyles(data),
      extractXlsxFreezePanes(data),
      extractXlsxSheetLayoutDefaults(data),
      extractXlsxConditionalFormats(data),
      extractXlsxSheetAnnotations(data),
      extractXlsxRichText(data),
      media,
    ),
    unsupported: detectXlsxUnsupportedFeatures(data, media),
  };
}

export interface XlsxSelectionStats {
  /** 选区非空单元格数量 */
  count: number;
  /** 数值单元格数量 */
  numericCount: number;
  sum: number;
  average: number | null;
}

/** 计算选区统计（计数 / 数值个数 / 求和 / 平均值） */
export function computeSelectionStats(
  sheet: XlsxSheetModel,
  bounds: { r1: number; c1: number; r2: number; c2: number },
): XlsxSelectionStats {
  let count = 0;
  let numericCount = 0;
  let sum = 0;
  const r1 = Math.max(0, bounds.r1);
  const c1 = Math.max(0, bounds.c1);
  const r2 = Math.min(sheet.rowCount - 1, bounds.r2);
  const c2 = Math.min(sheet.colCount - 1, bounds.c2);
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = sheet.cells[`${r}:${c}`];
      if (!cell) continue;
      if (cell.text !== "" || cell.formula) count += 1;
      if (typeof cell.value === "number") {
        numericCount += 1;
        sum += cell.value;
      }
    }
  }
  return {
    count,
    numericCount,
    sum,
    average: numericCount > 0 ? sum / numericCount : null,
  };
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 选区复制用 HTML 表格（含转义与保存的公式结果文本，供粘贴到富文本应用） */
export function buildXlsxRangeHtml(
  sheet: XlsxSheetModel,
  bounds: { r1: number; c1: number; r2: number; c2: number },
): string {
  const r1 = Math.max(0, bounds.r1);
  const c1 = Math.max(0, bounds.c1);
  const r2 = Math.min(sheet.rowCount - 1, bounds.r2);
  const c2 = Math.min(sheet.colCount - 1, bounds.c2);
  const rows: string[] = ["<table>"];
  for (let r = r1; r <= r2; r += 1) {
    const cells: string[] = [];
    for (let c = c1; c <= c2; c += 1) {
      const text = sheet.cells[`${r}:${c}`]?.text ?? "";
      cells.push(`<td>${escapeHtmlText(text)}</td>`);
    }
    rows.push(`<tr>${cells.join("")}</tr>`);
  }
  rows.push("</table>");
  return rows.join("");
}

export interface XlsxSearchHit {
  r: number;
  c: number;
}

/** 在当前 sheet 的展示文本或公式中查找匹配（行优先，支持搜索匹配选项） */
export function findXlsxMatches(
  sheet: XlsxSheetModel,
  rawQuery: string,
  options?: SearchMatchOptions,
): XlsxSearchHit[] {
  if (!rawQuery.trim()) return [];
  const hits: XlsxSearchHit[] = [];
  const matches = (value: string | undefined) =>
    value !== undefined && findMatchRanges(value, rawQuery, options).length > 0;
  for (let r = 0; r < sheet.rowCount; r++) {
    if (sheet.hiddenRows?.[r]) continue;
    for (let c = 0; c < sheet.colCount; c++) {
      if (sheet.hiddenCols?.[c]) continue;
      const cell = sheet.cells[`${r}:${c}`];
      if (!cell) continue;
      if (matches(cell.text) || matches(cell.formula)) {
        hits.push({ r, c });
      }
    }
  }
  return hits;
}

export interface XlsxSheetSearchSummary {
  sheetIndex: number;
  sheetName: string;
  count: number;
}

/** 统计其余工作表的命中数（当前表无结果时提示可跳转的工作表） */
export function findXlsxMatchesInOtherSheets(
  sheets: readonly XlsxSheetModel[],
  activeIndex: number,
  rawQuery: string,
  options?: SearchMatchOptions,
): XlsxSheetSearchSummary[] {
  if (!rawQuery.trim()) return [];
  const result: XlsxSheetSearchSummary[] = [];
  sheets.forEach((sheet, index) => {
    if (index === activeIndex) return;
    const count = findXlsxMatches(sheet, rawQuery, options).length;
    if (count > 0) {
      result.push({ sheetIndex: index, sheetName: sheet.name, count });
    }
  });
  return result;
}

export interface XlsxOutlineGroup {
  level: number;
  start: number;
  end: number;
}

/** 连续同层级（outlineLevel > 0）的行/列合并为分组区间 */
export function buildXlsxOutlineGroups(
  levels: readonly number[],
): XlsxOutlineGroup[] {
  const groups: XlsxOutlineGroup[] = [];
  let start = -1;
  let currentLevel = 0;
  for (let i = 0; i <= levels.length; i += 1) {
    const level = i < levels.length && levels[i]! > 0 ? levels[i]! : 0;
    if (level > 0 && level === currentLevel) continue;
    if (start >= 0) {
      groups.push({ level: currentLevel, start, end: i - 1 });
      start = -1;
      currentLevel = 0;
    }
    if (level > 0) {
      start = i;
      currentLevel = level;
    }
  }
  return groups;
}

/** 沿行列方向移动一格时跳过隐藏行/列；目标超出边界或无可视单元格时返回原位 */
export function stepVisibleIndex(
  current: number,
  delta: number,
  total: number,
  hidden: readonly boolean[] | undefined,
): number {
  let next = current + delta;
  while (next >= 0 && next < total) {
    if (!hidden?.[next]) return next;
    next += delta;
  }
  return current;
}
