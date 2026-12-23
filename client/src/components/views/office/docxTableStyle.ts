/**
 * DOCX 表格布局模型：从 document.xml 的 w:tbl 解析列宽/对齐/缩进/边框/单元格边距/合并/行高，
 * 供正文预览回填到 mammoth 生成的 table DOM。页眉页脚表格复用同一套单元格边距解析。
 */
import {
  attrOf,
  borderSideCss,
  childElement,
  collectStyleChain,
  findProperty,
  type DocxStyleSheet,
} from "./docxStyleModel";

export type CellMargins = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

/** Word 表格默认单元格边距：左右 108 twips（7.2px），上下 0 */
export const DEFAULT_CELL_MARGINS: CellMargins = {
  top: 0,
  right: 7.2,
  bottom: 0,
  left: 7.2,
};

export function parseCellMargins(el: Element | undefined): Partial<CellMargins> {
  const margins: Partial<CellMargins> = {};
  if (!el) return margins;
  const sides: Array<[string, keyof CellMargins]> = [
    ["top", "top"],
    ["left", "left"],
    ["start", "left"],
    ["bottom", "bottom"],
    ["right", "right"],
    ["end", "right"],
  ];
  for (const [name, side] of sides) {
    const marginEl = childElement(el, name);
    if (!marginEl) continue;
    const type = (attrOf(marginEl, "type") ?? "dxa").toLowerCase();
    if (type === "nil") {
      margins[side] = 0;
      continue;
    }
    const raw = Number(attrOf(marginEl, "w"));
    if (!Number.isFinite(raw)) continue;
    if (type === "dxa") {
      margins[side] = Math.round((raw / 15) * 10) / 10;
    }
  }
  return margins;
}

type Side = "top" | "right" | "bottom" | "left";

function borderSides(
  el: Element | undefined,
): Partial<Record<Side, string | null>> {
  const out: Partial<Record<Side, string | null>> = {};
  if (!el) return out;
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const borderEl = childElement(el, side);
    if (!borderEl) continue;
    out[side] = borderSideCss(borderEl);
  }
  return out;
}

export interface DocxBodyTableCellStyle {
  colStart: number;
  colEnd: number;
  colSpan: number;
  rowSpan: number;
  /** 内边距 / 底纹 / 垂直对齐 /（无网格时）单元格宽度 */
  css: string;
  tcBorders: Partial<Record<Side, string | null>>;
}

export interface DocxBodyTableRowStyle {
  heightPx?: number;
  cells: DocxBodyTableCellStyle[];
}

export interface DocxBodyTableStyle {
  /** 表格级内联样式（宽度/布局/对齐/缩进） */
  css: string;
  gridWidths: number[];
  hasExplicitBorders: boolean;
  outerBorders: Partial<Record<Side, string | null>>;
  insideH: string | null;
  insideV: string | null;
  rows: DocxBodyTableRowStyle[];
}

function twipsToPx(raw: number): number {
  return Math.round((raw / 15) * 10) / 10;
}

function buildTableCellStyle(
  tc: Element,
  hasGrid: boolean,
  tableMargins: Partial<CellMargins>,
  colStart: number,
  colEnd: number,
  colSpan: number,
): DocxBodyTableCellStyle {
  const tcPr = childElement(tc, "tcPr");
  const parts: string[] = [];
  const margins: CellMargins = {
    ...DEFAULT_CELL_MARGINS,
    ...tableMargins,
    ...parseCellMargins(tcPr ? childElement(tcPr, "tcMar") : undefined),
  };
  parts.push(
    `padding:${margins.top}px ${margins.right}px ${margins.bottom}px ${margins.left}px`,
  );
  const shd = childElement(tcPr, "shd");
  const fill = shd ? attrOf(shd, "fill") : undefined;
  if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) {
    parts.push(`background-color:#${fill}`);
  }
  const vAlignEl = childElement(tcPr, "vAlign");
  const vVal = vAlignEl ? attrOf(vAlignEl, "val") : undefined;
  if (vVal === "center") parts.push("vertical-align:middle");
  else if (vVal === "bottom") parts.push("vertical-align:bottom");
  else if (vVal === "top") parts.push("vertical-align:top");
  if (!hasGrid) {
    const tcW = childElement(tcPr, "tcW");
    if (tcW) {
      const type = attrOf(tcW, "type");
      const w = Number(attrOf(tcW, "w"));
      if (type === "dxa" && w > 0) {
        parts.push(`width:${Math.round(w / 15)}px`);
      } else if (type === "pct" && w > 0) {
        parts.push(`width:${Math.round((w / 50) * 100) / 100}%`);
      }
    }
  }
  return {
    colStart,
    colEnd,
    colSpan,
    rowSpan: 1,
    css: parts.join(";"),
    tcBorders: borderSides(tcPr ? childElement(tcPr, "tcBorders") : undefined),
  };
}

/** 从 w:tbl 解析表格布局（含 table style 基础属性继承） */
export function buildDocxBodyTableStyle(
  tbl: Element,
  styles: DocxStyleSheet,
): DocxBodyTableStyle {
  const tblPr = childElement(tbl, "tblPr");
  const tblStyleEl = childElement(tblPr, "tblStyle");
  const tableStyleChain = collectStyleChain(
    tblStyleEl ? attrOf(tblStyleEl, "val") : undefined,
    styles.tableStyles,
  );
  const tblPrSources: Array<Element | null | undefined> = [
    tblPr,
    ...tableStyleChain.map((style) => style.tblPr),
  ];
  const grid = childElement(tbl, "tblGrid");
  const gridWidths = grid
    ? Array.from(grid.children)
        .filter((child) => child.localName === "gridCol")
        .map((col) => {
          const raw = Number(attrOf(col, "w"));
          return Number.isFinite(raw) && raw > 0 ? Math.round(raw / 15) : 0;
        })
    : [];
  const hasGrid =
    gridWidths.length > 0 && gridWidths.every((width) => width > 0);
  const tableCss: string[] = [];
  if (hasGrid) {
    const total = gridWidths.reduce((sum, width) => sum + width, 0);
    tableCss.push(`width:${total}px`, "table-layout:fixed");
  } else {
    const tblW = findProperty(tblPrSources, "tblW");
    if (tblW) {
      const type = attrOf(tblW, "type");
      const w = Number(attrOf(tblW, "w"));
      if (type === "dxa" && w > 0) {
        tableCss.push(`width:${Math.round(w / 15)}px`);
        tableCss.push("table-layout:fixed");
      } else if (type === "pct" && w > 0) {
        tableCss.push(`width:${Math.round((w / 50) * 100) / 100}%`);
      }
    }
  }
  const jc = findProperty(tblPrSources, "jc");
  const align = jc ? attrOf(jc, "val") : undefined;
  if (align === "center") {
    tableCss.push("margin-left:auto", "margin-right:auto");
  } else if (align === "right" || align === "end") {
    tableCss.push("margin-left:auto");
  } else {
    const tblInd = findProperty(tblPrSources, "tblInd");
    if (tblInd) {
      const type = attrOf(tblInd, "type") ?? "dxa";
      const w = Number(attrOf(tblInd, "w"));
      if (type === "dxa" && Number.isFinite(w) && w !== 0) {
        tableCss.push(`margin-left:${twipsToPx(w)}px`);
      }
    }
  }
  const tblBorders = findProperty(tblPrSources, "tblBorders");
  const hasExplicitBorders = Boolean(tblBorders);
  const outerBorders = hasExplicitBorders ? borderSides(tblBorders) : {};
  let insideH: string | null = null;
  let insideV: string | null = null;
  if (tblBorders) {
    const hEl = childElement(tblBorders, "insideH");
    const vEl = childElement(tblBorders, "insideV");
    insideH = hEl ? borderSideCss(hEl) : null;
    insideV = vEl ? borderSideCss(vEl) : null;
  }
  const tableMargins = parseCellMargins(
    findProperty(tblPrSources, "tblCellMar"),
  );

  type MutableCell = DocxBodyTableCellStyle;
  const rows: DocxBodyTableRowStyle[] = [];
  const activeVertical = new Map<number, MutableCell>();
  for (const tr of Array.from(tbl.children).filter(
    (child) => child.localName === "tr",
  )) {
    const trPr = childElement(tr, "trPr");
    const trHeight = trPr ? childElement(trPr, "trHeight") : undefined;
    const heightRaw = trHeight ? Number(attrOf(trHeight, "val")) : Number.NaN;
    const row: DocxBodyTableRowStyle = {
      ...(Number.isFinite(heightRaw) && heightRaw > 0
        ? { heightPx: Math.round(heightRaw / 15) }
        : {}),
      cells: [],
    };
    let cursor = 0;
    const touchedOrigins = new Set<MutableCell>();
    for (const tc of Array.from(tr.children).filter(
      (child) => child.localName === "tc",
    )) {
      const tcPr = childElement(tc, "tcPr");
      const gridSpanEl = childElement(tcPr, "gridSpan");
      const spanRaw = gridSpanEl ? Number(attrOf(gridSpanEl, "val")) : 1;
      const colSpan = Number.isInteger(spanRaw) && spanRaw > 1 ? spanRaw : 1;
      const colStart = cursor;
      cursor += colSpan;
      const vMergeEl = childElement(tcPr, "vMerge");
      const vMergeVal = vMergeEl ? attrOf(vMergeEl, "val") : undefined;
      if (vMergeEl && vMergeVal !== "restart") {
        const origin = activeVertical.get(colStart);
        if (origin) {
          if (!touchedOrigins.has(origin)) {
            origin.rowSpan += 1;
            touchedOrigins.add(origin);
          }
          continue;
        }
      }
      const cell = buildTableCellStyle(
        tc,
        hasGrid,
        tableMargins,
        colStart,
        cursor,
        colSpan,
      );
      row.cells.push(cell);
      if (vMergeEl && vMergeVal === "restart") {
        for (let c = colStart; c < cursor; c += 1) {
          activeVertical.set(c, cell);
        }
      } else {
        for (let c = colStart; c < cursor; c += 1) {
          activeVertical.delete(c);
        }
      }
    }
    rows.push(row);
  }
  return {
    css: tableCss.join(";"),
    gridWidths: hasGrid ? gridWidths : [],
    hasExplicitBorders,
    outerBorders,
    insideH,
    insideV,
    rows,
  };
}

function appendStyle(el: Element, css: string): void {
  if (!css) return;
  const existing = el.getAttribute("style");
  el.setAttribute(
    "style",
    existing ? `${existing.replace(/;?\s*$/, ";")}${css}` : css,
  );
}

function cellBordersFor(
  table: DocxBodyTableStyle,
  cell: DocxBodyTableCellStyle,
  rowIndex: number,
  totalRows: number,
  rowSpan: number,
  totalCols: number,
): string {
  const sides: Array<[Side, boolean, string | null | undefined]> = [];
  if (table.hasExplicitBorders) {
    const top =
      rowIndex === 0
        ? (table.outerBorders.top ?? null)
        : table.insideH;
    const bottom =
      rowIndex + rowSpan >= totalRows
        ? (table.outerBorders.bottom ?? null)
        : table.insideH;
    const left =
      cell.colStart === 0
        ? (table.outerBorders.left ?? null)
        : table.insideV;
    const right =
      cell.colEnd >= totalCols
        ? (table.outerBorders.right ?? null)
        : table.insideV;
    sides.push(["top", true, cell.tcBorders.top ?? top]);
    sides.push(["right", true, cell.tcBorders.right ?? right]);
    sides.push(["bottom", true, cell.tcBorders.bottom ?? bottom]);
    sides.push(["left", true, cell.tcBorders.left ?? left]);
  } else {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      if (side in cell.tcBorders) {
        sides.push([side, true, cell.tcBorders[side]]);
      }
    }
  }
  return sides
    .filter(([, present]) => present)
    .map(([side, , css]) => `border-${side}:${css ?? "none"}`)
    .join(";");
}

/** 把表格布局样式回填到 mammoth 生成的 table DOM（按文档顺序一一对应） */
export function applyDocxBodyTables(
  html: string,
  tables: readonly DocxBodyTableStyle[],
): string {
  if (!html || tables.length === 0) return html;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(
      `<!doctype html><html><body>${html}</body></html>`,
      "text/html",
    );
  } catch {
    // @ignore-catch — DOM 解析失败时原样返回未回填 HTML
    return html;
  }
  const body = doc.body;
  if (!body) return html;
  const domTables = Array.from(body.querySelectorAll("table"));
  const count = Math.min(domTables.length, tables.length);
  for (let i = 0; i < count; i += 1) {
    const table = tables[i]!;
    const domTable = domTables[i]!;
    const domRows = Array.from(domTable.rows);
    if (
      domRows.length !== table.rows.length ||
      domRows.some(
        (row, idx) => row.cells.length !== table.rows[idx]!.cells.length,
      )
    ) {
      continue;
    }
    appendStyle(domTable, table.css);
    if (table.gridWidths.length > 0 && !domTable.querySelector("colgroup")) {
      const colgroup = doc.createElement("colgroup");
      for (const width of table.gridWidths) {
        const col = doc.createElement("col");
        col.setAttribute("style", `width:${width}px`);
        colgroup.appendChild(col);
      }
      domTable.insertBefore(colgroup, domTable.firstChild);
    }
    const totalRows = table.rows.length;
    const totalCols = table.rows.reduce((max, row) => {
      const rowMax = row.cells.reduce((m, cell) => Math.max(m, cell.colEnd), 0);
      return Math.max(max, rowMax);
    }, 0);
    for (let r = 0; r < domRows.length; r += 1) {
      const domRow = domRows[r]!;
      const rowStyle = table.rows[r]!;
      if (rowStyle.heightPx) {
        appendStyle(domRow, `height:${rowStyle.heightPx}px`);
      }
      for (let c = 0; c < domRow.cells.length; c += 1) {
        const domCell = domRow.cells[c]!;
        const cell = rowStyle.cells[c]!;
        const borderCss = cellBordersFor(
          table,
          cell,
          r,
          totalRows,
          cell.rowSpan,
          totalCols,
        );
        const css = [borderCss, cell.css].filter(Boolean).join(";");
        appendStyle(domCell, css);
      }
    }
  }
  return body.innerHTML;
}
