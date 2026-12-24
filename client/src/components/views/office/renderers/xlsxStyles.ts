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
  /** 文本旋转（0–180 角度，255 为竖排） */
  textRotation?: number;
  /** 左缩进（字符单位） */
  indent?: number;
  border?: XlsxBorderSides;
  /** 纯色背景填充（解析 theme/indexed/tint 后结果） */
  fill?: string;
  /** 内部用：含方括号段（颜色/条件）的数字格式代码，解析为单元格颜色后不写入表格模型 */
  numFmt?: string;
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
  textRotation?: number;
  indent?: number;
}

interface XfDef {
  fontId: number;
  fillId: number;
  borderId: number;
  numFmtId?: number;
  alignment?: AlignmentDef;
}

interface ColorResolver {
  colorIn: (xml: string) => string | undefined;
  fillColorIn: (xml: string) => string | undefined;
}

/** Excel 默认 64 色索引调色板（ECMA-376） */
const DEFAULT_INDEXED_COLORS = [
  "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF",
  "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF",
  "800000", "008000", "000080", "808000", "800080", "008080", "C0C0C0", "808080",
  "9999FF", "993366", "FFFFCC", "CCFFFF", "660066", "FF8080", "0066CC", "CCCCFF",
  "000080", "FF00FF", "FFFF00", "00FFFF", "800080", "800000", "008080", "0000FF",
  "00CCFF", "CCFFFF", "CCFFCC", "FFFF99", "99CCFF", "FF99CC", "CC99FF", "FFCC99",
  "3366FF", "33CCCC", "99CC00", "FFCC00", "FF9900", "FF6600", "666699", "969696",
  "003366", "339966", "003300", "333300", "993300", "993366", "333399", "333333",
];

/** OOXML theme 索引 → clrScheme 槽位名 */
const THEME_SLOT_BY_INDEX = [
  "lt1",
  "dk1",
  "lt2",
  "dk2",
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
  "hlink",
  "folHlink",
];

function applyTint(hex: string, tint: number | undefined): string {
  if (!hex || tint === undefined || !Number.isFinite(tint) || tint === 0) {
    return hex;
  }
  const raw = hex.replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) return hex;
  const num = parseInt(raw, 16);
  const apply = (channel: number) =>
    Math.max(
      0,
      Math.min(
        255,
        Math.round(
          tint > 0
            ? channel + (255 - channel) * tint
            : channel * (1 + tint),
        ),
      ),
    );
  const r = apply((num >> 16) & 255);
  const g = apply((num >> 8) & 255);
  const b = apply(num & 255);
  return (
    "#" +
    [r, g, b]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

function parseThemeColors(themeXml: string | undefined): string[] {
  const colors = new Array<string>(THEME_SLOT_BY_INDEX.length).fill("#000000");
  if (!themeXml) return colors;
  const scheme =
    /<(?:[\w-]+:)?clrScheme\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?clrScheme>/.exec(
      themeXml,
    )?.[1] ?? "";
  THEME_SLOT_BY_INDEX.forEach((slot, index) => {
    const slotMatch = new RegExp(
      `<(?:[\\w-]+:)?${slot}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${slot}>`,
    ).exec(scheme);
    if (!slotMatch) return;
    const inner = slotMatch[1] ?? "";
    const srgb = /<(?:[\w-]+:)?srgbClr\b[^>]*\bval="([0-9a-fA-F]{6})"/.exec(
      inner,
    )?.[1];
    const sys = /<(?:[\w-]+:)?sysClr\b[^>]*\blastClr="([0-9a-fA-F]{6})"/.exec(
      inner,
    )?.[1];
    if (srgb) colors[index] = `#${srgb}`;
    else if (sys) colors[index] = `#${sys}`;
  });
  return colors;
}

function parseIndexedColors(stylesXml: string): string[] {
  const colors = DEFAULT_INDEXED_COLORS.map((hex) => `#${hex}`);
  const block =
    /<(?:[\w-]+:)?indexedColors\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?indexedColors>/.exec(
      stylesXml,
    )?.[1];
  if (!block) return colors;
  const parsed: string[] = [];
  for (const match of block.matchAll(
    /<(?:[\w-]+:)?rgbColor\b[^>]*\brgb="([0-9a-fA-F]{6,8})"/g,
  )) {
    const css = rgbaToCss(match[1]);
    if (css) parsed.push(css);
  }
  if (parsed.length > 0) return parsed;
  return colors;
}

export interface XlsxColorTools {
  colorIn: (xml: string) => string | undefined;
  fillIn: (xml: string) => string | undefined;
}

/** 供条件格式等模块解析 rgb/theme/indexed 颜色（含 tint 与主题/索引调色板） */
export function createXlsxColorTools(
  stylesXml: string,
  themeXml?: string,
): XlsxColorTools {
  const resolver = createColorResolver(stylesXml, themeXml);
  return {
    colorIn: (xml) => resolver.colorIn(xml),
    fillIn: (xml) => resolver.fillColorIn(xml),
  };
}

function createColorResolver(
  stylesXml: string,
  themeXml: string | undefined,
): ColorResolver {
  const theme = parseThemeColors(themeXml);
  const indexed = parseIndexedColors(stylesXml);
  const resolveTag = (tag: string | undefined): string | undefined => {
    if (!tag) return undefined;
    const tintRaw = readXmlAttr(tag, "tint");
    const tint =
      tintRaw !== undefined && Number.isFinite(Number(tintRaw))
        ? Number(tintRaw)
        : undefined;
    const rgb = readXmlAttr(tag, "rgb");
    if (rgb) {
      const css = rgbaToCss(rgb);
      if (css) return applyTint(css, tint);
    }
    const themeRaw = readXmlAttr(tag, "theme");
    if (themeRaw !== undefined) {
      const idx = Number(themeRaw);
      if (Number.isInteger(idx) && idx >= 0 && idx < theme.length) {
        return applyTint(theme[idx]!, tint);
      }
    }
    const indexedRaw = readXmlAttr(tag, "indexed");
    if (indexedRaw !== undefined) {
      const idx = Number(indexedRaw);
      if (Number.isInteger(idx) && idx >= 0 && idx < indexed.length) {
        return applyTint(indexed[idx]!, tint);
      }
    }
    return undefined;
  };
  return {
    colorIn: (xml) => resolveTag(findTag(xml, "color")),
    fillColorIn: (xml) =>
      resolveTag(findTag(xml, "fgColor")) ?? resolveTag(findTag(xml, "bgColor")),
  };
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

function extractColor(
  snippet: string,
  resolver: ColorResolver,
): string | undefined {
  return resolver.colorIn(snippet);
}

function parseFonts(stylesXml: string, resolver: ColorResolver): FontDef[] {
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
    const color = extractColor(body, resolver);
    if (color) font.color = color;
    defs.push(font);
  }
  return defs;
}

function parseBorders(stylesXml: string, resolver: ColorResolver): BorderDef[] {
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
      const color = extractColor(sm[2] ?? "", resolver) ?? "#000000";
      border[side] = `${BORDER_STYLE_CSS[style] ?? "1px solid"} ${color}`;
    }
    defs.push(border);
  }
  return defs;
}

function parseFills(stylesXml: string, resolver: ColorResolver): Array<string | undefined> {
  const block = /<fills\b[^>]*>([\s\S]*?)<\/fills>/.exec(stylesXml)?.[1] ?? "";
  const defs: Array<string | undefined> = [];
  const re = /<fill(?:\s[^>]*)?>([\s\S]*?)<\/fill>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const body = match[1] ?? "";
    const patternTag = /<patternFill\b[^>]*>/.exec(body)?.[0] ?? "";
    const patternType = readXmlAttr(patternTag, "patternType");
    if (patternType !== "solid") {
      defs.push(undefined);
      continue;
    }
    defs.push(resolver.fillColorIn(body));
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
    const fillId = Number(readXmlAttr(openTag, "fillId") ?? 0) || 0;
    const borderId = Number(readXmlAttr(openTag, "borderId") ?? 0) || 0;
    const numFmtIdRaw = readXmlAttr(openTag, "numFmtId");
    const numFmtId = numFmtIdRaw !== undefined ? Number(numFmtIdRaw) : NaN;
    const alignmentTag = findTag(inner, "alignment");
    const rotationRaw = alignmentTag
      ? Number(readXmlAttr(alignmentTag, "textRotation"))
      : Number.NaN;
    const indentRaw = alignmentTag
      ? Number(readXmlAttr(alignmentTag, "indent"))
      : Number.NaN;
    const alignment: AlignmentDef | undefined = alignmentTag
      ? {
          horizontal: readXmlAttr(alignmentTag, "horizontal"),
          vertical: readXmlAttr(alignmentTag, "vertical"),
          wrapText:
            readXmlAttr(alignmentTag, "wrapText") === "1" ||
            readXmlAttr(alignmentTag, "wrapText") === "true",
          ...(Number.isFinite(rotationRaw) && rotationRaw > 0
            ? { textRotation: Math.min(255, Math.max(0, Math.round(rotationRaw))) }
            : {}),
          ...(Number.isFinite(indentRaw) && indentRaw > 0
            ? { indent: Math.round(indentRaw) }
            : {}),
        }
      : undefined;
    defs.push({
      fontId,
      fillId,
      borderId,
      ...(Number.isInteger(numFmtId) ? { numFmtId } : {}),
      alignment,
    });
  }
  return defs;
}

/** 解析自定义数字格式（numFmts：numFmtId → formatCode），解码 XML 实体 */
function parseNumFmts(stylesXml: string): Map<number, string> {
  const formats = new Map<number, string>();
  const block =
    /<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/.exec(stylesXml)?.[1] ?? "";
  for (const match of block.matchAll(/<numFmt\b[^>]*?\/?>/g)) {
    const id = Number(readXmlAttr(match[0], "numFmtId"));
    const code = readXmlAttr(match[0], "formatCode");
    if (!Number.isInteger(id) || !code) continue;
    formats.set(
      id,
      code
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&"),
    );
  }
  return formats;
}

/** 数字格式中的命名颜色与 [ColorN] 索引调色板（Excel 默认 64 色，N 为 0-based 索引） */
const NUM_FMT_NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  blue: "#0000FF",
  cyan: "#00FFFF",
  green: "#00FF00",
  magenta: "#FF00FF",
  red: "#FF0000",
  white: "#FFFFFF",
  yellow: "#FFFF00",
};

/** 按分号拆分格式段（忽略引号内与转义字符），并按值正负/类型选取对应段 */
function pickNumFmtSection(
  format: string,
  value: number | string | undefined,
): string {
  const sections: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < format.length; i += 1) {
    const ch = format[i]!;
    if (ch === "\\") {
      current += ch;
      if (i + 1 < format.length) {
        current += format[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      sections.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  sections.push(current);
  if (sections.length === 1) return sections[0]!;
  if (typeof value === "number") {
    if (value < 0 && sections.length >= 2) return sections[1]!;
    if (value === 0 && sections.length >= 3) return sections[2]!;
    return sections[0]!;
  }
  if (typeof value === "string" && sections.length >= 4) return sections[3]!;
  return sections[0]!;
}

/**
 * 解析数字格式颜色段（如 `#,##0.00;[Red]-#,##0.00` / `[Blue]...`）对应单元格文本色；
 * SheetJS CE 只输出格式化文本，不保留颜色段，需在构建表格模型时按值正负补回。
 */
export function resolveXlsxNumFmtColor(
  numFmt: string | undefined,
  value: number | string | undefined,
): string | undefined {
  if (!numFmt) return undefined;
  const section = pickNumFmtSection(numFmt, value);
  const token = /\[([^\]]+)\]/.exec(section)?.[1]?.trim();
  if (!token) return undefined;
  const named = NUM_FMT_NAMED_COLORS[token.toLowerCase()];
  if (named) return named;
  const indexed = /^color\s*(\d+)$/i.exec(token);
  if (indexed) {
    const idx = Number(indexed[1]);
    const hex =
      Number.isInteger(idx) && idx >= 0 && idx < DEFAULT_INDEXED_COLORS.length
        ? DEFAULT_INDEXED_COLORS[idx]
        : undefined;
    return hex ? `#${hex}` : undefined;
  }
  return undefined;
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
  fills: Array<string | undefined>,
  numFmts: Map<number, string>,
): XlsxCellStyle | null {
  if (!xf) return null;
  const style: XlsxCellStyle = {};
  if (xf.numFmtId !== undefined) {
    const format = numFmts.get(xf.numFmtId);
    if (format && format.includes("[")) style.numFmt = format;
  }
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
  const fill = fills[xf.fillId];
  if (fill) style.fill = fill;
  if (xf.alignment) {
    const align = normalizeAlign(xf.alignment.horizontal);
    if (align) style.align = align;
    const verticalAlign = normalizeVertical(xf.alignment.vertical);
    if (verticalAlign) style.verticalAlign = verticalAlign;
    if (xf.alignment.wrapText) style.wrap = true;
    if (xf.alignment.textRotation !== undefined) {
      style.textRotation = xf.alignment.textRotation;
    }
    if (xf.alignment.indent !== undefined) {
      style.indent = xf.alignment.indent;
    }
  }
  return Object.keys(style).length > 0 ? style : null;
}

/** 解析 workbook.xml + rels，返回「工作表名 → 压缩包内 worksheet 路径」 */
export function parseSheetTargets(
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

export interface XlsxSheetStyleContext {
  /** 单元格地址（A1 形式）→ 样式 */
  cells: Map<string, XlsxCellStyle>;
  /** 列默认样式（0-based 列号），供未显式指定 s 的单元格继承 */
  colStyles: Map<number, XlsxCellStyle>;
  /** 行默认样式（0-based 行号），供未显式指定 s 的单元格继承 */
  rowStyles: Map<number, XlsxCellStyle>;
}

/** A1 引用 → 0-based 行列坐标；非法引用返回 null */
function parseCellRef(ref: string): { row: number; col: number } | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!match) return null;
  let col = 0;
  for (const ch of match[1]!.toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]) - 1, col: col - 1 };
}

/** 解析 zip 内所有工作表的样式上下文（单元格 + 行/列默认样式继承） */
export function extractXlsxSheetStyles(
  data: ArrayBuffer | Uint8Array,
): Map<string, XlsxSheetStyleContext> {
  const result = new Map<string, XlsxSheetStyleContext>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          name === "xl/styles.xml" ||
          /^xl\/theme\/theme\d+\.xml$/.test(name) ||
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
    const themeEntry = [...files.entries()].find(([name]) =>
      /^xl\/theme\/theme\d+\.xml$/.test(name),
    );
    const resolver = createColorResolver(
      stylesXml,
      themeEntry ? strFromU8(themeEntry[1]) : undefined,
    );
    const fonts = parseFonts(stylesXml, resolver);
    const borders = parseBorders(stylesXml, resolver);
    const fills = parseFills(stylesXml, resolver);
    const xfs = parseCellXfs(stylesXml);
    const numFmts = parseNumFmts(stylesXml);
    const targets = parseSheetTargets(getFile);

    const styleCache = new Map<number, XlsxCellStyle | null>();
    const resolveStyle = (styleIndex: number): XlsxCellStyle | null => {
      if (!Number.isInteger(styleIndex) || styleIndex <= 0) return null;
      if (!styleCache.has(styleIndex)) {
        styleCache.set(
          styleIndex,
          resolveCellStyle(xfs[styleIndex], fonts, borders, fills, numFmts),
        );
      }
      return styleCache.get(styleIndex) ?? null;
    };

    for (const [sheetName, sheetPath] of targets) {
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const sheetXml = strFromU8(sheetBytes);
      // 工作表使用范围（用于把整列默认样式收敛到实际渲染列）
      const dimTag = /<dimension\b[^>]*>/.exec(sheetXml)?.[0];
      const dimRef = dimTag ? readXmlAttr(dimTag, "ref") : undefined;
      const dimEnd = dimRef
        ? parseCellRef(dimRef.split(":").pop() ?? "")
        : null;
      const maxColLimit = dimEnd ? dimEnd.col + 1 : 16384;

      // 列默认样式：<col min max style>
      const colStyleIds = new Map<number, number>();
      const colRe = /<col\b([^>]*?)\/?>/g;
      let colMatch: RegExpExecArray | null;
      while ((colMatch = colRe.exec(sheetXml)) !== null) {
        const tag = `<col ${colMatch[1] ?? ""}>`;
        const styleId = Number(readXmlAttr(tag, "style") ?? 0);
        if (!Number.isInteger(styleId) || styleId <= 0) continue;
        const minRaw = Number(readXmlAttr(tag, "min") ?? 1);
        const maxRaw = Number(readXmlAttr(tag, "max") ?? minRaw);
        const min = Math.max(
          1,
          Number.isFinite(minRaw) ? Math.floor(minRaw) : 1,
        );
        const max = Math.min(
          maxColLimit,
          Number.isFinite(maxRaw) ? Math.floor(maxRaw) : min,
        );
        for (let col = min; col <= max; col += 1) {
          colStyleIds.set(col - 1, styleId);
        }
      }

      // 行默认样式：<row r s>
      const rowStyleIds = new Map<number, number>();
      const rowRe = /<row\b([^>]*?)\/?>/g;
      let rowMatch: RegExpExecArray | null;
      while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
        const tag = `<row ${rowMatch[1] ?? ""}>`;
        const rowIndex = Number(readXmlAttr(tag, "r"));
        const styleId = Number(readXmlAttr(tag, "s") ?? 0);
        if (!Number.isInteger(rowIndex) || rowIndex <= 0) continue;
        if (!Number.isInteger(styleId) || styleId <= 0) continue;
        rowStyleIds.set(rowIndex - 1, styleId);
      }

      const colStyles = new Map<number, XlsxCellStyle>();
      for (const [col, styleId] of colStyleIds) {
        const style = resolveStyle(styleId);
        if (style) colStyles.set(col, style);
      }
      const rowStyles = new Map<number, XlsxCellStyle>();
      for (const [row, styleId] of rowStyleIds) {
        const style = resolveStyle(styleId);
        if (style) rowStyles.set(row, style);
      }

      const sheetStyles = new Map<string, XlsxCellStyle>();
      const cellRe = /<c\b([^>]*?)\/?>/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(sheetXml)) !== null) {
        const tag = `<c ${cellMatch[1] ?? ""}>`;
        const ref = readXmlAttr(tag, "r");
        if (!ref) continue;
        const pos = parseCellRef(ref);
        if (!pos) continue;
        const sAttr = readXmlAttr(tag, "s");
        // 单元格显式样式优先，其次行默认样式，再次列默认样式（与 Excel 继承顺序一致）
        const styleIndex =
          sAttr !== undefined
            ? Number(sAttr) || 0
            : (rowStyleIds.get(pos.row) ?? colStyleIds.get(pos.col) ?? 0);
        const style = resolveStyle(styleIndex);
        if (style) sheetStyles.set(ref.toUpperCase(), style);
      }
      if (sheetStyles.size > 0 || colStyles.size > 0 || rowStyles.size > 0) {
        result.set(sheetName, { cells: sheetStyles, colStyles, rowStyles });
      }
    }
  } catch {
    // @ignore-catch — 损坏/非 zip 文件不提供样式，预览其余能力不受影响
    return result;
  }
  return result;
}

/** 解析 zip 内所有工作表的单元格样式，返回「工作表名 → (单元格地址 → 样式)」 */
export function extractXlsxCellStyles(
  data: ArrayBuffer | Uint8Array,
): Map<string, Map<string, XlsxCellStyle>> {
  const result = new Map<string, Map<string, XlsxCellStyle>>();
  for (const [sheetName, ctx] of extractXlsxSheetStyles(data)) {
    if (ctx.cells.size > 0) result.set(sheetName, ctx.cells);
  }
  return result;
}
