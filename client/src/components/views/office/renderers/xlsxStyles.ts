/**
 * xlsxStyles — 解析 xlsx 样式表与单元格样式索引（预览用）
 *
 * SheetJS CE 的 cellStyles 只把填充映射到 cell.s，字体/边框/对齐不会挂到单元格上；
 * 这里直接读取 styles.xml + worksheet XML，把每个单元格的样式整理为可序列化对象，
 * 供 XlsxRenderer 展示粗体/斜体/字号/颜色、边框与对齐。
 */

import { strFromU8, unzipSync } from "fflate";

export interface XlsxBorderSides {
  top?: string;
  right?: string;
  bottom?: string;
  left?: string;
}

export interface XlsxCellStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontFamily?: string;
  fontSize?: number;
  color?: string;
  align?: "left" | "center" | "right" | "justify";
  verticalAlign?: "top" | "middle" | "bottom";
  wrap?: boolean;
  border?: XlsxBorderSides;
}

interface FontDef {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontFamily?: string;
  fontSize?: number;
  color?: string;
}

interface BorderDef extends XlsxBorderSides {}

interface AlignmentDef {
  horizontal?: string;
  vertical?: string;
  wrapText?: boolean;
}

interface XfDef {
  fontId: number;
  borderId: number;
  alignment?: AlignmentDef;
}

const BORDER_STYLE_CSS: Record<string, string> = {
  thin: "1px solid",
  hair: "1px solid",
  medium: "2px solid",
  thick: "3px solid",
  dashed: "1px dashed",
  dotted: "1px dotted",
  double: "3px double",
  mediumdashed: "2px dashed",
  dashdot: "1px dashed",
  mediumdashdot: "2px dashed",
  dashdotdot: "1px dotted",
  mediumdashdotdot: "2px dotted",
  slantdashdot: "1px dashed",
};

function readXmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return match?.[1];
}

function findTag(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}\\b[^>]*>`).exec(xml)?.[0];
}

function hasEnabledTag(xml: string, name: string): boolean {
  const tag = findTag(xml, name);
  if (!tag) return false;
  const value = readXmlAttr(tag, "val");
  return value !== "0" && value !== "false";
}

function rgbaToCss(rgb: string | undefined): string | undefined {
  if (!rgb) return undefined;
  const hex = rgb.trim().replace(/^#/, "");
  if (/^[0-9a-f]{8}$/i.test(hex)) return `#${hex.slice(2)}`;
  if (/^[0-9a-f]{6}$/i.test(hex)) return `#${hex}`;
  return undefined;
}

function extractColor(snippet: string): string | undefined {
  const tag = findTag(snippet, "color");
  if (!tag) return undefined;
  return rgbaToCss(readXmlAttr(tag, "rgb"));
}

function parseFonts(stylesXml: string): FontDef[] {
  const block = /<fonts\b[^>]*>([\s\S]*?)<\/fonts>/.exec(stylesXml)?.[1] ?? "";
  const defs: FontDef[] = [];
  const re = /<font(?:\s[^>]*)?>([\s\S]*?)<\/font>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const body = match[1] ?? "";
    const font: FontDef = {};
    if (hasEnabledTag(body, "b")) font.bold = true;
    if (hasEnabledTag(body, "i")) font.italic = true;
    const underlineTag = findTag(body, "u");
    if (underlineTag) {
      const uVal = readXmlAttr(underlineTag, "val");
      if (uVal !== "none" && uVal !== "false") font.underline = true;
    }
    if (hasEnabledTag(body, "strike")) font.strike = true;
    const nameTag = findTag(body, "name");
    const fontFamily = nameTag ? readXmlAttr(nameTag, "val") : undefined;
    if (fontFamily) font.fontFamily = fontFamily;
    const sizeTag = findTag(body, "sz");
    const size = sizeTag ? Number(readXmlAttr(sizeTag, "val")) : Number.NaN;
    if (Number.isFinite(size) && size > 0) font.fontSize = size;
    const color = extractColor(body);
    if (color) font.color = color;
    defs.push(font);
  }
  return defs;
}

function parseBorders(stylesXml: string): BorderDef[] {
  const block =
    /<borders\b[^>]*>([\s\S]*?)<\/borders>/.exec(stylesXml)?.[1] ?? "";
  const re = /<border(?:\s[^>]*)?>([\s\S]*?)<\/border>/g;
  const defs: BorderDef[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const body = match[1] ?? "";
    const border: BorderDef = {};
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const sideRe = new RegExp(
        `<${side}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${side}>)`,
      );
      const sm = sideRe.exec(body);
      if (!sm) continue;
      const style = (
        readXmlAttr(`<${side} ${sm[1] ?? ""}>`, "style") ?? ""
      ).toLowerCase();
      if (!style || style === "none") continue;
      const color = extractColor(sm[2] ?? "") ?? "#000000";
      border[side] = `${BORDER_STYLE_CSS[style] ?? "1px solid"} ${color}`;
    }
    defs.push(border);
  }
  return defs;
}

function parseCellXfs(stylesXml: string): XfDef[] {
  const block =
    /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? "";
  const re = /<xf\b([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/g;
  const defs: XfDef[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const openTag = `<xf ${match[1] ?? ""}>`;
    const inner = match[2] ?? "";
    const fontId = Number(readXmlAttr(openTag, "fontId") ?? 0) || 0;
    const borderId = Number(readXmlAttr(openTag, "borderId") ?? 0) || 0;
    const alignmentTag = findTag(inner, "alignment");
    const alignment: AlignmentDef | undefined = alignmentTag
      ? {
          horizontal: readXmlAttr(alignmentTag, "horizontal"),
          vertical: readXmlAttr(alignmentTag, "vertical"),
          wrapText:
            readXmlAttr(alignmentTag, "wrapText") === "1" ||
            readXmlAttr(alignmentTag, "wrapText") === "true",
        }
      : undefined;
    defs.push({ fontId, borderId, alignment });
  }
  return defs;
}

function normalizeAlign(value: string | undefined): XlsxCellStyle["align"] {
  if (
    value === "left" ||
    value === "center" ||
    value === "right" ||
    value === "justify"
  ) {
    return value;
  }
  if (value === "centerContinuous") return "center";
  return undefined;
}

function normalizeVertical(
  value: string | undefined,
): XlsxCellStyle["verticalAlign"] {
  if (value === "top" || value === "bottom") return value;
  if (value === "center" || value === "middle") return "middle";
  return undefined;
}

function resolveCellStyle(
  xf: XfDef | undefined,
  fonts: FontDef[],
  borders: BorderDef[],
): XlsxCellStyle | null {
  if (!xf) return null;
  const style: XlsxCellStyle = {};
  const font = fonts[xf.fontId];
  if (xf.fontId > 0 && font) {
    if (font.bold) style.bold = true;
    if (font.italic) style.italic = true;
    if (font.underline) style.underline = true;
    if (font.strike) style.strike = true;
    if (font.fontFamily) style.fontFamily = font.fontFamily;
    if (font.fontSize) style.fontSize = font.fontSize;
    if (font.color) style.color = font.color;
  }
  const border = borders[xf.borderId];
  if (border && (border.top || border.right || border.bottom || border.left)) {
    style.border = border;
  }
  if (xf.alignment) {
    const align = normalizeAlign(xf.alignment.horizontal);
    if (align) style.align = align;
    const verticalAlign = normalizeVertical(xf.alignment.vertical);
    if (verticalAlign) style.verticalAlign = verticalAlign;
    if (xf.alignment.wrapText) style.wrap = true;
  }
  return Object.keys(style).length > 0 ? style : null;
}

/** 解析 workbook.xml + rels，返回「工作表名 → 压缩包内 worksheet 路径」 */
function parseSheetTargets(
  getFile: (path: string) => Uint8Array | undefined,
): Map<string, string> {
  const targets = new Map<string, string>();
  const workbookXml = getFile("xl/workbook.xml");
  const relsXml = getFile("xl/_rels/workbook.xml.rels");
  if (!workbookXml || !relsXml) return targets;
  const workbookText = strFromU8(workbookXml);
  const relsText = strFromU8(relsXml);

  const rels = new Map<string, string>();
  const relRe = /<Relationship\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = relRe.exec(relsText)) !== null) {
    const id = readXmlAttr(match[0], "Id");
    const target = readXmlAttr(match[0], "Target");
    if (id && target) rels.set(id, target);
  }

  const sheetRe = /<sheet\b[^>]*>/g;
  while ((match = sheetRe.exec(workbookText)) !== null) {
    const name = readXmlAttr(match[0], "name");
    const rid = readXmlAttr(match[0], "r:id");
    if (!name || !rid) continue;
    const target = rels.get(rid);
    if (!target) continue;
    const normalized = target.startsWith("/")
      ? target.slice(1)
      : target.toLowerCase().startsWith("xl/")
        ? target
        : `xl/${target.replace(/^\.\//, "")}`;
    targets.set(name, normalized.toLowerCase());
  }
  return targets;
}

export interface XlsxFreezePane {
  /** 冻结的顶部行数（ySplit） */
  rows: number;
  /** 冻结的左侧列数（xSplit） */
  cols: number;
}

/** 解析各工作表冻结窗格设置（sheetView 中 state="frozen" 的 pane） */
export function extractXlsxFreezePanes(
  data: ArrayBuffer | Uint8Array,
): Map<string, XlsxFreezePane> {
  const result = new Map<string, XlsxFreezePane>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
        );
      },
    });
    const files = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(extracted)) {
      files.set(name.toLowerCase(), content);
    }
    const getFile = (path: string) => files.get(path.toLowerCase());
    const targets = parseSheetTargets(getFile);
    for (const [sheetName, sheetPath] of targets) {
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const sheetXml = strFromU8(sheetBytes);
      const paneTag = /<pane\b[^>]*>/.exec(sheetXml)?.[0];
      if (!paneTag) continue;
      const state = readXmlAttr(paneTag, "state");
      if (state && state !== "frozen" && state !== "frozenSplit") continue;
      const rows = Math.max(0, Math.floor(Number(readXmlAttr(paneTag, "ySplit") ?? 0) || 0));
      const cols = Math.max(0, Math.floor(Number(readXmlAttr(paneTag, "xSplit") ?? 0) || 0));
      if (rows > 0 || cols > 0) result.set(sheetName, { rows, cols });
    }
  } catch {
    // @ignore-catch — 损坏/非 zip 文件不提供冻结窗格，预览其余能力不受影响
    return result;
  }
  return result;
}

export interface XlsxSheetLayoutDefaults {
  /** sheetFormatPr defaultRowHeight（单位：磅） */
  defaultRowHeightPt?: number;
  /** sheetFormatPr defaultColWidth（单位：Excel 字符宽） */
  defaultColWidthChars?: number;
}

/** 解析各工作表 sheetFormatPr 默认行高/列宽 */
export function extractXlsxSheetLayoutDefaults(
  data: ArrayBuffer | Uint8Array,
): Map<string, XlsxSheetLayoutDefaults> {
  const result = new Map<string, XlsxSheetLayoutDefaults>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
        );
      },
    });
    const files = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(extracted)) {
      files.set(name.toLowerCase(), content);
    }
    const getFile = (path: string) => files.get(path.toLowerCase());
    const targets = parseSheetTargets(getFile);
    for (const [sheetName, sheetPath] of targets) {
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const formatTag = /<sheetFormatPr\b[^>]*>/.exec(strFromU8(sheetBytes))?.[0];
      if (!formatTag) continue;
      const defaults: XlsxSheetLayoutDefaults = {};
      const rowHeight = Number(readXmlAttr(formatTag, "defaultRowHeight"));
      if (Number.isFinite(rowHeight) && rowHeight > 0) {
        defaults.defaultRowHeightPt = rowHeight;
      }
      const colWidth = Number(readXmlAttr(formatTag, "defaultColWidth"));
      if (Number.isFinite(colWidth) && colWidth > 0) {
        defaults.defaultColWidthChars = colWidth;
      }
      if (
        defaults.defaultRowHeightPt !== undefined ||
        defaults.defaultColWidthChars !== undefined
      ) {
        result.set(sheetName, defaults);
      }
    }
  } catch {
    // @ignore-catch — 损坏/非 zip 文件不提供默认行高列宽，预览其余能力不受影响
    return result;
  }
  return result;
}

/** 解析 zip 内所有工作表的单元格样式，返回「工作表名 → (单元格地址 → 样式)」 */
export function extractXlsxCellStyles(
  data: ArrayBuffer | Uint8Array,
): Map<string, Map<string, XlsxCellStyle>> {
  const result = new Map<string, Map<string, XlsxCellStyle>>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          name === "xl/styles.xml" ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
        );
      },
    });
    const files = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(extracted)) {
      files.set(name.toLowerCase(), content);
    }
    const getFile = (path: string) => files.get(path.toLowerCase());
    const stylesBytes = getFile("xl/styles.xml");
    if (!stylesBytes) return result;
    const stylesXml = strFromU8(stylesBytes);
    const fonts = parseFonts(stylesXml);
    const borders = parseBorders(stylesXml);
    const xfs = parseCellXfs(stylesXml);
    const targets = parseSheetTargets(getFile);

    for (const [sheetName, sheetPath] of targets) {
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const sheetXml = strFromU8(sheetBytes);
      const sheetStyles = new Map<string, XlsxCellStyle>();
      const cellRe = /<c\b([^>]*?)\/?>/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(sheetXml)) !== null) {
        const tag = `<c ${cellMatch[1] ?? ""}>`;
        const ref = readXmlAttr(tag, "r");
        const sAttr = readXmlAttr(tag, "s");
        if (!ref || !sAttr) continue;
        const styleIndex = Number(sAttr);
        if (!Number.isInteger(styleIndex) || styleIndex <= 0) continue;
        const style = resolveCellStyle(xfs[styleIndex], fonts, borders);
        if (style) sheetStyles.set(ref, style);
      }
      if (sheetStyles.size > 0) result.set(sheetName, sheetStyles);
    }
  } catch {
    // @ignore-catch — 损坏/非 zip 文件不提供样式，预览其余能力不受影响
    return result;
  }
  return result;
}
