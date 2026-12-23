/**
 * DOCX 预览扩展信息（页眉 / 页脚 / 手动分页符）提取。
 *
 * mammoth 默认忽略页眉页脚与 `w:pageBreakBefore`：
 * - 从 docx 压缩包解析最后一个 sectPr 引用的页眉/页脚（支持 PAGE / NUMPAGES 域）；
 * - 将段落属性 `w:pageBreakBefore` 预补丁为分页符 run，供 mammoth 统一转换为标记；
 * - 输出可直接渲染的转义 HTML，页码以 `{{PAGE}}` / `{{NUMPAGES}}` 占位。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

/** 归一化后的分页符标记 class（mammoth 将 br[type=page] 映射为 hr） */
export const DOCX_PAGE_BREAK_CLASS = "docx-page-break";
/** 分节标记 class（预补丁段落被 mammoth 输出后归一化为零高度元素） */
export const DOCX_SECTION_BREAK_CLASS = "docx-section-break";
/** 写入 docx 段落的节标记文本前缀/后缀（用于把节边界穿透 mammoth 带到 HTML 层） */
export const DOCX_SECTION_MARKER_PREFIX = "@@LIRI_SECTION_BREAK_";
export const DOCX_SECTION_MARKER_SUFFIX = "@@";

export type DocxPageNumberFormat =
  | "decimal"
  | "decimalZero"
  | "lowerRoman"
  | "upperRoman"
  | "lowerLetter"
  | "upperLetter"
  | "chineseCounting"
  | "chineseCountingThousand"
  | "numberInDash"
  | "decimalEnclosedCircle";

export interface DocxSectionChrome {
  headerHtml: string | null;
  footerHtml: string | null;
  firstHeaderHtml: string | null;
  firstFooterHtml: string | null;
  evenHeaderHtml: string | null;
  evenFooterHtml: string | null;
  titlePage: boolean;
  evenAndOddHeaders: boolean;
  /** 页面尺寸与边距（px，来自 sectPr 的 pgSz/pgMar；缺省为 A4 + 56px 边距） */
  pageWidth: number;
  pageHeight: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  /** 页眉/页脚距页面边缘距离（px，来自 header/footer 属性） */
  headerDistance: number;
  footerDistance: number;
  /** 本节首页页码（来自 pgNumType/@start；缺省表示接续上一节） */
  pageNumberStart?: number;
  /** 页码格式（来自 pgNumType/@fmt，缺省 decimal） */
  pageNumberFormat?: DocxPageNumberFormat;
}

export interface DocxPageChrome extends DocxSectionChrome {
  /** 各节页眉页脚/纸张配置（按文档顺序；旧缓存无此字段时按单节处理） */
  sections: DocxSectionChrome[];
}

const DEFAULT_SECTION_CHROME: DocxSectionChrome = {
  headerHtml: null,
  footerHtml: null,
  firstHeaderHtml: null,
  firstFooterHtml: null,
  evenHeaderHtml: null,
  evenFooterHtml: null,
  titlePage: false,
  evenAndOddHeaders: false,
  pageWidth: 794,
  pageHeight: 1123,
  marginTop: 56,
  marginBottom: 56,
  marginLeft: 56,
  marginRight: 56,
  headerDistance: 24,
  footerDistance: 24,
};

export const EMPTY_DOCX_CHROME: DocxPageChrome = {
  ...DEFAULT_SECTION_CHROME,
  sections: [DEFAULT_SECTION_CHROME],
};

function attrOf(el: Element, localName: string): string | undefined {
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === localName || attr.name.endsWith(`:${localName}`)) {
      return attr.value;
    }
  }
  return undefined;
}

function readXmlTagAttr(tag: string, localName: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)(?:[\\w-]+:)?${localName}="([^"]*)"`);
  return re.exec(tag)?.[1];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isEnabledProp(el: Element | null): boolean {
  if (!el) return false;
  const val = attrOf(el, "val");
  return val !== "0" && val !== "false";
}

const PAGE_NUMBER_FORMAT_MAP: Record<string, DocxPageNumberFormat> = {
  ROMAN: "upperRoman",
  roman: "lowerRoman",
  ALPHABETIC: "upperLetter",
  alphabetic: "lowerLetter",
  ARABIC: "decimal",
  Arabic: "decimal",
  ARABICDASH: "numberInDash",
  ArabicDash: "numberInDash",
};

const WORD_HIGHLIGHT_COLORS: Record<string, string> = {
  yellow: "#FFFF00",
  green: "#00FF00",
  cyan: "#00FFFF",
  magenta: "#FF00FF",
  blue: "#0000FF",
  red: "#FF0000",
  darkBlue: "#000080",
  darkCyan: "#008080",
  darkGreen: "#008000",
  darkMagenta: "#800080",
  darkRed: "#800000",
  darkYellow: "#808000",
  darkGray: "#808080",
  lightGray: "#C0C0C0",
  black: "#000000",
  white: "#FFFFFF",
};

function fieldFormatSwitch(instr: string): DocxPageNumberFormat | undefined {
  const switchMatch = /\\\*\s*([A-Za-z]+)/.exec(instr);
  return switchMatch ? PAGE_NUMBER_FORMAT_MAP[switchMatch[1]!] : undefined;
}

function fieldToken(instr: string): string | null {
  const normalized = instr.replace(/\s+/g, " ").trim().toUpperCase();
  if (!normalized) return null;
  const format = fieldFormatSwitch(instr);
  if (/^PAGE(?:\s|\\|$)/.test(normalized)) {
    return format ? `{{PAGE:${format}}}` : "{{PAGE}}";
  }
  if (/^NUMPAGES(?:\s|\\|$)/.test(normalized)) {
    return format ? `{{NUMPAGES:${format}}}` : "{{NUMPAGES}}";
  }
  if (/^SECTIONPAGES(?:\s|\\|$)/.test(normalized)) {
    return format ? `{{SECTIONPAGES:${format}}}` : "{{SECTIONPAGES}}";
  }
  return null;
}

function toRoman(value: number, upper: boolean): string {
  if (!Number.isFinite(value) || value <= 0 || value > 3999) {
    return String(value);
  }
  const numerals: Array<[number, string]> = [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ];
  let rest = Math.floor(value);
  let out = "";
  for (const [num, sym] of numerals) {
    while (rest >= num) {
      out += sym;
      rest -= num;
    }
  }
  return upper ? out : out.toLowerCase();
}

function toLetters(value: number, upper: boolean): string {
  if (!Number.isFinite(value) || value <= 0) return String(value);
  let rest = Math.floor(value);
  let out = "";
  while (rest > 0) {
    rest -= 1;
    out = String.fromCharCode(65 + (rest % 26)) + out;
    rest = Math.floor(rest / 26);
  }
  return upper ? out : out.toLowerCase();
}

function toChineseNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0 || value > 9999) {
    return String(value);
  }
  const digits = "零一二三四五六七八九";
  const units = ["", "十", "百", "千"];
  const n = Math.floor(value);
  if (n < 10) return digits[n]!;
  if (n < 20) return `十${n % 10 === 0 ? "" : digits[n % 10]!}`;
  const text = String(n);
  const parts: string[] = [];
  let zeroPending = false;
  for (let i = 0; i < text.length; i += 1) {
    const digit = Number(text[i]);
    const position = text.length - 1 - i;
    if (digit === 0) {
      zeroPending = parts.length > 0;
      continue;
    }
    if (zeroPending) {
      parts.push("零");
      zeroPending = false;
    }
    parts.push(digits[digit]! + units[position]!);
  }
  return parts.join("");
}

/** 按 Word 页码格式（decimal/罗马数字/字母/中文数字）格式化页码 */
export function formatDocxPageNumber(
  value: number,
  format?: DocxPageNumberFormat,
): string {
  switch (format) {
    case "upperRoman":
      return toRoman(value, true);
    case "lowerRoman":
      return toRoman(value, false);
    case "upperLetter":
      return toLetters(value, true);
    case "lowerLetter":
      return toLetters(value, false);
    case "chineseCounting":
    case "chineseCountingThousand":
      return toChineseNumber(value);
    case "decimalZero":
      return Number.isFinite(value)
        ? String(Math.max(0, Math.trunc(value))).padStart(2, "0")
        : String(value);
    case "numberInDash":
      return `-${value}-`;
    case "decimalEnclosedCircle": {
      const n = Number.isFinite(value) ? Math.trunc(value) : 0;
      if (n >= 1 && n <= 20) return String.fromCodePoint(0x2460 + n - 1);
      if (n >= 21 && n <= 35) return String.fromCodePoint(0x3251 + n - 21);
      if (n >= 36 && n <= 50) return String.fromCodePoint(0x32b1 + n - 36);
      return String(value);
    }
    default:
      return String(value);
  }
}

interface FieldState {
  instr: string;
  phase: "instr" | "result";
  token: string | null;
  emitted: boolean;
}

interface HeaderFooterContext {
  files: Record<string, Uint8Array>;
  rels: Map<string, string>;
  styles: DocxStyleSheet;
}

interface DocxStyleDef {
  basedOn?: string;
  pPr?: Element;
  rPr?: Element;
}

interface DocxStyleSheet {
  paragraphStyles: Map<string, DocxStyleDef>;
  characterStyles: Map<string, DocxStyleDef>;
  defaultPPr?: Element;
  defaultRPr?: Element;
}

function childElement(
  parent: Element | null | undefined,
  localName: string,
): Element | undefined {
  if (!parent) return undefined;
  return Array.from(parent.children).find(
    (child) => child.localName === localName,
  );
}

function findProperty(
  sources: Array<Element | null | undefined>,
  localName: string,
): Element | undefined {
  for (const source of sources) {
    const child = childElement(source, localName);
    if (child) return child;
  }
  return undefined;
}

function parseDocxStyles(xml: string | undefined): DocxStyleSheet {
  const sheet: DocxStyleSheet = {
    paragraphStyles: new Map(),
    characterStyles: new Map(),
  };
  if (!xml) return sheet;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return sheet;
    const docDefaults = doc.getElementsByTagNameNS("*", "docDefaults")[0];
    if (docDefaults) {
      const pPrDefault = docDefaults.getElementsByTagNameNS("*", "pPrDefault")[0];
      const rPrDefault = docDefaults.getElementsByTagNameNS("*", "rPrDefault")[0];
      sheet.defaultPPr = pPrDefault ? childElement(pPrDefault, "pPr") : undefined;
      sheet.defaultRPr = rPrDefault ? childElement(rPrDefault, "rPr") : undefined;
    }
    for (const styleEl of Array.from(
      doc.getElementsByTagNameNS("*", "style"),
    )) {
      const type = attrOf(styleEl, "type");
      if (type !== "paragraph" && type !== "character") continue;
      const styleId = attrOf(styleEl, "styleId");
      if (!styleId) continue;
      const basedOnEl = childElement(styleEl, "basedOn");
      const def: DocxStyleDef = {
        basedOn: basedOnEl ? attrOf(basedOnEl, "val") : undefined,
        pPr: childElement(styleEl, "pPr"),
        rPr: childElement(styleEl, "rPr"),
      };
      if (type === "paragraph") sheet.paragraphStyles.set(styleId, def);
      else sheet.characterStyles.set(styleId, def);
    }
  } catch {
    // @ignore-catch — styles.xml 损坏时不影响页眉页脚基础渲染
  }
  return sheet;
}

function collectStyleChain(
  styleId: string | undefined,
  styles: Map<string, DocxStyleDef>,
): DocxStyleDef[] {
  const chain: DocxStyleDef[] = [];
  const seen = new Set<string>();
  let current = styleId;
  while (current && !seen.has(current) && chain.length < 12) {
    seen.add(current);
    const def = styles.get(current);
    if (!def) break;
    chain.push(def);
    current = def.basedOn;
  }
  return chain;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
  svg: "image/svg+xml",
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(
      ...Array.from(bytes.subarray(i, i + chunk)),
    );
  }
  return btoa(binary);
}

function resolvePartTarget(basePath: string, target: string): string {
  const clean = target.replace(/^\/+/, "");
  if (!target.startsWith("/")) {
    const baseDir = basePath.slice(0, basePath.lastIndexOf("/"));
    const parts = baseDir.split("/").filter(Boolean);
    for (const seg of clean.split("/")) {
      if (seg === "..") parts.pop();
      else if (seg && seg !== ".") parts.push(seg);
    }
    return parts.join("/");
  }
  return clean;
}

function mediaDataUri(
  ctx: HeaderFooterContext,
  relId: string | undefined,
): string | undefined {
  if (!relId) return undefined;
  const target = ctx.rels.get(relId);
  if (!target) return undefined;
  const entry = Object.entries(ctx.files).find(
    ([name]) => name.toLowerCase() === target.toLowerCase(),
  );
  if (!entry) return undefined;
  const ext = target.split(".").pop()?.toLowerCase() ?? "";
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) return undefined;
  try {
    return `data:${mime};base64,${bytesToBase64(entry[1])}`;
  } catch {
    // @ignore-catch — 单张页眉页脚图片编码失败时跳过，不影响文字
    return undefined;
  }
}

/** 从 mc:AlternateContent 中取优先分支（Choice 优先，缺失时回退 Fallback） */
function alternateContentBranch(el: Element): Element | undefined {
  const branches = Array.from(el.children);
  return (
    branches.find((child) => child.localName === "Choice") ??
    branches.find((child) => child.localName === "Fallback")
  );
}

function renderDrawing(el: Element, ctx: HeaderFooterContext): string {
  const descendants = Array.from(el.querySelectorAll("*"));
  const parts: string[] = [];
  const blip = descendants.find((node) => node.localName === "blip");
  const embed = blip ? attrOf(blip, "embed") : undefined;
  const src = mediaDataUri(ctx, embed);
  if (src) {
    const extent = descendants.find((node) => node.localName === "extent");
    const cy = extent ? Number(attrOf(extent, "cy")) : Number.NaN;
    const heightPx =
      Number.isFinite(cy) && cy > 0 ? Math.min(32, Math.max(12, Math.round(cy / 9525))) : 18;
    parts.push(
      `<img src="${src}" alt="" style="display:inline-block;height:${heightPx}px;width:auto;max-width:100%;vertical-align:middle"/>`,
    );
  } else {
    // 旧式 VML 图片：<v:shape><v:imagedata r:id="..."/>
    const imageData = descendants.find((node) => node.localName === "imagedata");
    const vmlSrc = imageData
      ? mediaDataUri(ctx, attrOf(imageData, "id"))
      : undefined;
    if (vmlSrc) {
      const shape = descendants.find((node) => node.localName === "shape");
      const shapeStyle = shape ? attrOf(shape, "style") ?? "" : "";
      const heightRaw = /height\s*:\s*([\d.]+)\s*pt/i.exec(shapeStyle)?.[1];
      const widthRaw = /width\s*:\s*([\d.]+)\s*pt/i.exec(shapeStyle)?.[1];
      const heightPx = heightRaw
        ? Math.min(48, Math.max(12, Math.round(Number(heightRaw) * (96 / 72))))
        : 18;
      const widthPx = widthRaw
        ? Math.min(240, Math.max(12, Math.round(Number(widthRaw) * (96 / 72))))
        : null;
      parts.push(
        `<img src="${vmlSrc}" alt="" style="display:inline-block;height:${heightPx}px;${widthPx ? `width:${widthPx}px;` : "width:auto;"}max-width:100%;vertical-align:middle"/>`,
      );
    }
  }
  // DrawingML / VML 文本框：页眉页脚常用形状承载说明文字
  for (const txbx of descendants.filter(
    (node) => node.localName === "txbxContent",
  )) {
    const html = collectBlocks(txbx, ctx);
    if (html) {
      parts.push(
        `<div style="display:inline-block;vertical-align:middle">${html}</div>`,
      );
      break;
    }
  }
  return parts.join("");
}

const TAB_MARKER = '<span data-docx-tab="1"></span>';

/** 把带 tab 标记的段落 HTML 拆分为多段（保留各段 run 行内样式） */
function splitHtmlByTabs(html: string): string[] {
  const doc = new DOMParser().parseFromString(
    `<div id="docx-tab-root">${html}</div>`,
    "text/html",
  );
  const root = doc.getElementById("docx-tab-root");
  if (!root) return [html];
  const segments: string[] = [""];
  const appendChunk = (node: Node, stack: Element[]) => {
    let inner: Node;
    if (node.nodeType === 3) {
      inner = doc.createTextNode(node.textContent ?? "");
    } else if (node.nodeType === 1) {
      inner = node.cloneNode(true);
    } else {
      return;
    }
    let current: Node = inner;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const clone = stack[i]!.cloneNode(false) as Element;
      clone.appendChild(current);
      current = clone;
    }
    const holder = doc.createElement("div");
    holder.appendChild(current);
    segments[segments.length - 1] += holder.innerHTML;
  };
  const walkNode = (node: Node, stack: Element[]) => {
    if (node.nodeType === 3) {
      if ((node.textContent ?? "").length > 0) appendChunk(node, stack);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.hasAttribute("data-docx-tab")) {
      segments.push("");
      return;
    }
    if (el.localName === "br") {
      appendChunk(el, stack);
      return;
    }
    const nextStack = [...stack, el];
    for (const child of Array.from(el.childNodes)) walkNode(child, nextStack);
  };
  for (const child of Array.from(root.childNodes)) walkNode(child, []);
  return segments;
}

function segmentHasContent(segment: string): boolean {
  if (/<(?:img|table|br)\b/i.test(segment)) return true;
  return segment.replace(/<[^>]*>/g, "").trim().length > 0;
}

interface DocxTabStop {
  pos: number;
  val: string;
}

function parseTabStops(tabsEl: Element | undefined): DocxTabStop[] {
  if (!tabsEl) return [];
  return Array.from(tabsEl.children)
    .filter((child) => child.localName === "tab")
    .map((child) => ({
      pos: Number(attrOf(child, "pos") ?? 0) || 0,
      val: (attrOf(child, "val") ?? "left").toLowerCase(),
    }))
    .filter((stop) => stop.val !== "clear" && stop.val !== "bar")
    .sort((a, b) => a.pos - b.pos);
}

function borderCssStyle(val: string): string {
  const lower = val.toLowerCase();
  if (lower === "none" || lower === "nil") return "";
  if (lower.includes("double")) return "double";
  if (lower.includes("dot")) return "dotted";
  if (lower.includes("dash")) return "dashed";
  return "solid";
}

function borderSideCss(borderEl: Element): string | null {
  const val = attrOf(borderEl, "val") ?? "single";
  const cssStyle = borderCssStyle(val);
  if (!cssStyle) return null;
  const sz = Number(attrOf(borderEl, "sz") ?? 4);
  const width = Number.isFinite(sz) && sz > 0
    ? Math.max(1, Math.round((sz / 6) * 100) / 100)
    : 1;
  const colorRaw = attrOf(borderEl, "color");
  const color =
    colorRaw && /^[0-9a-fA-F]{6}$/.test(colorRaw)
      ? `#${colorRaw}`
      : "#000000";
  return `${width}px ${cssStyle} ${color}`;
}

function parseParagraphStyleParts(
  sources: Array<Element | null | undefined>,
): string[] {
  const parts: string[] = [];
  const pBdr = findProperty(sources, "pBdr");
  if (pBdr) {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const borderEl = Array.from(pBdr.children).find(
        (child) => child.localName === side,
      );
      if (!borderEl) continue;
      const css = borderSideCss(borderEl);
      if (!css) continue;
      parts.push(`border-${side}:${css}`);
      const space = Number(attrOf(borderEl, "space"));
      if (Number.isFinite(space) && space > 0) {
        parts.push(
          `padding-${side}:${Math.round(space * (96 / 72) * 10) / 10}px`,
        );
      }
    }
  }
  const spacing = findProperty(sources, "spacing");
  if (spacing) {
    const before = Number(attrOf(spacing, "before"));
    const after = Number(attrOf(spacing, "after"));
    if (Number.isFinite(before) && before > 0) {
      parts.push(`margin-top:${Math.round((before / 15) * 10) / 10}px`);
    }
    if (Number.isFinite(after) && after > 0) {
      parts.push(`margin-bottom:${Math.round((after / 15) * 10) / 10}px`);
    }
    const lineRaw = Number(attrOf(spacing, "line"));
    const lineRule = (attrOf(spacing, "lineRule") ?? "auto").toLowerCase();
    if (Number.isFinite(lineRaw) && lineRaw > 0) {
      if (lineRule === "exact" || lineRule === "atleast") {
        parts.push(`line-height:${Math.round((lineRaw / 15) * 10) / 10}px`);
      } else {
        parts.push(`line-height:${Math.round((lineRaw / 240) * 100) / 100}`);
      }
    }
  }
  const ind = findProperty(sources, "ind");
  if (ind) {
    const leftRaw = Number(attrOf(ind, "left") ?? attrOf(ind, "start"));
    const rightRaw = Number(attrOf(ind, "right") ?? attrOf(ind, "end"));
    const firstLineRaw = Number(attrOf(ind, "firstLine"));
    const hangingRaw = Number(attrOf(ind, "hanging"));
    const toPx = (value: number) => Math.round((value / 15) * 10) / 10;
    if (Number.isFinite(leftRaw) && leftRaw > 0) {
      parts.push(`margin-left:${toPx(leftRaw)}px`);
    }
    if (Number.isFinite(rightRaw) && rightRaw > 0) {
      parts.push(`margin-right:${toPx(rightRaw)}px`);
    }
    if (Number.isFinite(hangingRaw) && hangingRaw > 0) {
      parts.push(`text-indent:-${toPx(hangingRaw)}px`);
    } else if (Number.isFinite(firstLineRaw) && firstLineRaw > 0) {
      parts.push(`text-indent:${toPx(firstLineRaw)}px`);
    }
  }
  const shd = findProperty(sources, "shd");
  if (shd) {
    const fill = attrOf(shd, "fill");
    if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) {
      parts.push(`background-color:#${fill}`);
    }
  }
  return parts;
}

function renderParagraph(p: Element, ctx: HeaderFooterContext): string {
  const pPr = childElement(p, "pPr");
  const pStyleEl = childElement(pPr, "pStyle");
  const paragraphStyleChain = collectStyleChain(
    pStyleEl ? attrOf(pStyleEl, "val") : undefined,
    ctx.styles.paragraphStyles,
  );
  const pPrSources: Array<Element | null | undefined> = [
    pPr,
    ...paragraphStyleChain.map((style) => style.pPr),
    ctx.styles.defaultPPr,
  ];
  const findPPr = (name: string) => findProperty(pPrSources, name);
  const jc = findPPr("jc");
  const alignRaw = jc ? attrOf(jc, "val") : undefined;
  const align =
    alignRaw === "center"
      ? "center"
      : alignRaw === "right" || alignRaw === "end"
        ? "right"
        : alignRaw === "both" || alignRaw === "distribute"
          ? "justify"
          : undefined;
  const tabStops = parseTabStops(findPPr("tabs"));
  const hasTabStops = tabStops.length > 0;
  const paragraphStyles = parseParagraphStyleParts(pPrSources);
  const hasDecorativeStyle = paragraphStyles.some(
    (part) =>
      part.startsWith("border-") || part.startsWith("background-color"),
  );

  const fields: FieldState[] = [];
  const emittedTabAlignments: string[] = [];
  const styleForRun = (rEl: Element): string[] => {
    const rPr = childElement(rEl, "rPr");
    const rStyleEl = childElement(rPr, "rStyle");
    const characterStyleChain = collectStyleChain(
      rStyleEl ? attrOf(rStyleEl, "val") : undefined,
      ctx.styles.characterStyles,
    );
    const rPrSources: Array<Element | null | undefined> = [
      rPr,
      ...characterStyleChain.map((style) => style.rPr),
      childElement(pPr, "rPr"),
      ...paragraphStyleChain.map((style) => style.rPr),
      ctx.styles.defaultRPr,
    ];
    const styles: string[] = [];
    const find = (name: string) => findProperty(rPrSources, name) ?? null;
    if (isEnabledProp(find("b"))) styles.push("font-weight:700");
    if (isEnabledProp(find("i"))) styles.push("font-style:italic");
    const u = find("u");
    const uVal = u ? attrOf(u, "val") : undefined;
    const decorations: string[] = [];
    if (u && uVal !== "none" && isEnabledProp(u)) decorations.push("underline");
    if (
      isEnabledProp(find("strike")) ||
      isEnabledProp(find("dstrike"))
    ) {
      decorations.push("line-through");
    }
    if (decorations.length > 0) {
      styles.push(`text-decoration:${decorations.join(" ")}`);
    }
    if (isEnabledProp(find("caps"))) styles.push("text-transform:uppercase");
    if (isEnabledProp(find("smallCaps"))) {
      styles.push("font-variant:small-caps");
    }
    const vertAlign = find("vertAlign");
    const vertVal = vertAlign ? attrOf(vertAlign, "val") : undefined;
    if (vertVal === "superscript") styles.push("vertical-align:super");
    else if (vertVal === "subscript") styles.push("vertical-align:sub");
    const sz = find("sz");
    const szVal = sz ? Number(attrOf(sz, "val")) : Number.NaN;
    if (Number.isFinite(szVal) && szVal > 0) {
      styles.push(`font-size:${Math.round(szVal / 2 * (96 / 72) * 10) / 10}px`);
    }
    const rFonts = find("rFonts");
    if (rFonts) {
      const font =
        attrOf(rFonts, "eastAsia") ??
        attrOf(rFonts, "ascii") ??
        attrOf(rFonts, "hAnsi");
      if (font) {
        const safeFont = font.replace(/["'<>;{}]/g, "");
        styles.push(
          `font-family:'${safeFont}', 'Microsoft YaHei', sans-serif`,
        );
      }
    }
    const color = find("color");
    const colorVal = color ? attrOf(color, "val") : undefined;
    if (colorVal && /^[0-9a-fA-F]{6}$/.test(colorVal)) {
      styles.push(`color:#${colorVal}`);
    }
    const highlight = find("highlight");
    const highlightVal = highlight ? attrOf(highlight, "val") : undefined;
    const highlightColor = highlightVal
      ? WORD_HIGHLIGHT_COLORS[highlightVal]
      : undefined;
    if (highlightColor) {
      styles.push(`background-color:${highlightColor}`);
    } else {
      const rShd = find("shd");
      const fill = rShd ? attrOf(rShd, "fill") : undefined;
      if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) {
        styles.push(`background-color:#${fill}`);
      }
    }
    return styles;
  };
  const suppressed = () =>
    fields.length > 0 &&
    fields[fields.length - 1]!.phase === "result" &&
    fields[fields.length - 1]!.token !== null;
  let html = "";

  const walk = (node: Node): void => {
    if (node.nodeType === 3) return;
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const local = el.localName;
    if (local === "pPr" || local === "rPr" || local === "instrText") {
      if (local === "instrText" && fields.length > 0) {
        const top = fields[fields.length - 1]!;
        if (top.phase === "instr") top.instr += el.textContent ?? "";
      }
      return;
    }
    if (local === "fldSimple") {
      const instr = attrOf(el, "instr") ?? "";
      const token = fieldToken(instr);
      if (token) {
        const resultRun = Array.from(el.querySelectorAll("*")).find(
          (node) => node.localName === "r" && childElement(node, "t"),
        );
        const styles = resultRun ? styleForRun(resultRun) : [];
        html +=
          styles.length > 0
            ? `<span style="${styles.join(";")}">${token}</span>`
            : token;
      } else {
        for (const child of Array.from(el.childNodes)) walk(child);
      }
      return;
    }
    if (local === "fldChar") {
      const type = attrOf(el, "fldCharType");
      if (type === "begin") {
        fields.push({ instr: "", phase: "instr", token: null, emitted: false });
      } else if (type === "separate" && fields.length > 0) {
        const top = fields[fields.length - 1]!;
        top.token = fieldToken(top.instr);
        top.phase = "result";
      } else if (type === "end" && fields.length > 0) {
        const top = fields.pop()!;
        if (top.token && !top.emitted) html += top.token;
      }
      return;
    }
    if (local === "t") {
      if (!suppressed()) html += escapeHtml(el.textContent ?? "");
      return;
    }
    if (local === "tab") {
      if (!suppressed()) {
        if (hasTabStops) {
          emittedTabAlignments.push(
            tabStops[emittedTabAlignments.length]?.val ?? "left",
          );
          html += TAB_MARKER;
        } else {
          html += "&emsp;";
        }
      }
      return;
    }
    if (local === "br" || local === "cr") {
      if (!suppressed()) html += "<br/>";
      return;
    }
    if (local === "drawing" || local === "pict") {
      if (!suppressed()) html += renderDrawing(el, ctx);
      return;
    }
    if (local === "AlternateContent") {
      // mc:AlternateContent 同时含 Choice 与 Fallback 两份等价内容，只取其一避免重复渲染
      const branch = alternateContentBranch(el);
      if (branch) {
        for (const child of Array.from(branch.childNodes)) walk(child);
      }
      return;
    }
    if (local === "r") {
      const styles = styleForRun(el);
      const before = html.length;
      const activeField =
        fields.length > 0 ? fields[fields.length - 1]! : undefined;
      if (
        activeField &&
        activeField.phase === "result" &&
        activeField.token &&
        !activeField.emitted &&
        Array.from(el.querySelectorAll("*")).some(
          (node) => node.localName === "t",
        )
      ) {
        // 页码域占位符在结果 run 处输出，以继承结果 run 的字体/颜色/加粗等格式
        html += activeField.token;
        activeField.emitted = true;
      }
      for (const child of Array.from(el.childNodes)) walk(child);
      if (styles.length > 0 && html.length > before) {
        html =
          html.slice(0, before) +
          `<span style="${styles.join(";")}">` +
          html.slice(before) +
          "</span>";
      }
      return;
    }
    // 其余容器（hyperlink / smartTag / ins 等）递归
    for (const child of Array.from(el.childNodes)) walk(child);
  };

  for (const child of Array.from(p.childNodes)) walk(child);
  if (!html.trim() && !hasDecorativeStyle) return "";

  let bodyHtml = html;
  let tabLayout = false;
  if (hasTabStops && html.includes("data-docx-tab")) {
    const rawSegments = splitHtmlByTabs(html);
    const segments = rawSegments.filter(segmentHasContent);
    if (segments.length >= 1) {
      const slots: Record<"left" | "center" | "right", string> = {
        left: "",
        center: "",
        right: "",
      };
      let slotsValid = true;
      if (rawSegments.length >= 2) {
        for (let i = 0; i < rawSegments.length; i += 1) {
          const segment = rawSegments[i]!;
          if (!segmentHasContent(segment)) continue;
          const rawAlign = i === 0 ? "left" : emittedTabAlignments[i - 1];
          const slot =
            rawAlign === "center"
              ? "center"
              : rawAlign === "right" || rawAlign === "decimal"
                ? "right"
                : rawAlign === "left"
                  ? "left"
                  : null;
          if (!slot || slots[slot]) {
            slotsValid = false;
            break;
          }
          slots[slot] = segment;
        }
      }
      if (rawSegments.length >= 2 && slotsValid) {
        // 按各 tab 制表位对齐方式放入左/中/右槽位，兼容仅前导 tab 右对齐与左+中两段
        tabLayout = true;
        bodyHtml =
          '<div style="display:grid;grid-template-columns:1fr auto 1fr;align-items:baseline">' +
          `<span style="justify-self:start">${slots.left}</span>` +
          `<span style="justify-self:center;text-align:center">${slots.center}</span>` +
          `<span style="justify-self:end;text-align:right">${slots.right}</span>` +
          "</div>";
      } else if (segments.length >= 2) {
        tabLayout = true;
        bodyHtml =
          `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px">` +
          segments.map((segment) => `<span>${segment}</span>`).join("") +
          "</div>";
      } else {
        bodyHtml = segments[0]!;
      }
    }
  }
  const divStyles: string[] = [];
  if (align && !tabLayout) divStyles.push(`text-align:${align}`);
  divStyles.push(...paragraphStyles);
  return `<div${divStyles.length > 0 ? ` style="${divStyles.join(";")}"` : ""}>${bodyHtml}</div>`;
}

type CellMargins = { top: number; right: number; bottom: number; left: number };

/** Word 表格默认单元格边距：左右 108 twips（7.2px），上下 0 */
const DEFAULT_CELL_MARGINS: CellMargins = {
  top: 0,
  right: 7.2,
  bottom: 0,
  left: 7.2,
};

function parseCellMargins(el: Element | undefined): Partial<CellMargins> {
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

function headerTableCellStyle(
  tc: Element,
  hasGrid: boolean,
  tableMargins: Partial<CellMargins>,
): string {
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
  const vAlignEl = childElement(tcPr, "vAlign");
  const vVal = vAlignEl ? attrOf(vAlignEl, "val") : undefined;
  parts.push(
    `vertical-align:${vVal === "center" ? "middle" : vVal === "bottom" ? "bottom" : "top"}`,
  );
  const shd = childElement(tcPr, "shd");
  const fill = shd ? attrOf(shd, "fill") : undefined;
  if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) {
    parts.push(`background-color:#${fill}`);
  }
  const tcBorders = childElement(tcPr, "tcBorders");
  if (tcBorders) {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const borderEl = childElement(tcBorders, side);
      if (!borderEl) continue;
      const css = borderSideCss(borderEl);
      if (css) parts.push(`border-${side}:${css}`);
    }
  }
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
  return parts.join(";");
}

function renderHeaderTable(tbl: Element, ctx: HeaderFooterContext): string {
  const rows = Array.from(tbl.children).filter(
    (child) => child.localName === "tr",
  );
  if (rows.length === 0) return "";
  const tblPr = childElement(tbl, "tblPr");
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
  const tableStyles: string[] = [
    "width:100%",
    "border-collapse:collapse",
    "margin:0",
  ];
  if (hasGrid) {
    const total = gridWidths.reduce((sum, width) => sum + width, 0);
    tableStyles[0] = `width:${total}px`;
    tableStyles.push("table-layout:fixed");
  } else if (tblPr) {
    const tblW = childElement(tblPr, "tblW");
    if (tblW) {
      const type = attrOf(tblW, "type");
      const w = Number(attrOf(tblW, "w"));
      if (type === "dxa" && w > 0) {
        tableStyles[0] = `width:${Math.round(w / 15)}px`;
      } else if (type === "pct" && w > 0) {
        tableStyles[0] = `width:${Math.round((w / 50) * 100) / 100}%`;
      }
    }
  }
  const jc = tblPr ? childElement(tblPr, "jc") : undefined;
  const align = jc ? attrOf(jc, "val") : undefined;
  if (align === "center") {
    tableStyles.push("margin-left:auto", "margin-right:auto");
  } else if (align === "right" || align === "end") {
    tableStyles.push("margin-left:auto");
  }
  const tblBorders = tblPr ? childElement(tblPr, "tblBorders") : undefined;
  const insideHEl = tblBorders ? childElement(tblBorders, "insideH") : undefined;
  const insideVEl = tblBorders ? childElement(tblBorders, "insideV") : undefined;
  const insideH = insideHEl ? borderSideCss(insideHEl) : null;
  const insideV = insideVEl ? borderSideCss(insideVEl) : null;
  if (tblBorders) {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const borderEl = childElement(tblBorders, side);
      if (!borderEl) continue;
      const css = borderSideCss(borderEl);
      if (css) tableStyles.push(`border-${side}:${css}`);
    }
  }
  const tableMargins = parseCellMargins(
    tblPr ? childElement(tblPr, "tblCellMar") : undefined,
  );

  type CellEntry = {
    colSpan: number;
    colEnd: number;
    rowSpan: number;
    style: string;
    inner: string;
  };
  const gridRows: CellEntry[][] = [];
  const rowStyles: string[] = [];
  const activeVertical = new Map<number, CellEntry>();
  let totalColumns = gridWidths.length;
  for (const tr of rows) {
    const trPr = childElement(tr, "trPr");
    const trHeight = trPr ? childElement(trPr, "trHeight") : undefined;
    const heightRaw = trHeight ? Number(attrOf(trHeight, "val")) : Number.NaN;
    rowStyles.push(
      Number.isFinite(heightRaw) && heightRaw > 0
        ? ` style="height:${Math.round(heightRaw / 15)}px"`
        : "",
    );
    const cells = Array.from(tr.children).filter(
      (child) => child.localName === "tc",
    );
    let cursor = 0;
    const entries: CellEntry[] = [];
    const touchedOrigins = new Set<CellEntry>();
    for (const tc of cells) {
      const tcPr = childElement(tc, "tcPr");
      const gridSpanEl = childElement(tcPr, "gridSpan");
      const spanRaw = gridSpanEl ? Number(attrOf(gridSpanEl, "val")) : 1;
      const colSpan = Number.isInteger(spanRaw) && spanRaw > 1 ? spanRaw : 1;
      const col = cursor;
      cursor += colSpan;
      const vMergeEl = childElement(tcPr, "vMerge");
      const vMergeVal = vMergeEl ? attrOf(vMergeEl, "val") : undefined;
      if (vMergeEl && vMergeVal !== "restart") {
        const origin = activeVertical.get(col);
        if (origin) {
          if (!touchedOrigins.has(origin)) {
            origin.rowSpan += 1;
            touchedOrigins.add(origin);
          }
          continue;
        }
      }
      const entry: CellEntry = {
        colSpan,
        colEnd: cursor,
        rowSpan: 1,
        style: headerTableCellStyle(tc, hasGrid, tableMargins),
        inner: collectBlocks(tc, ctx),
      };
      totalColumns = Math.max(totalColumns, cursor);
      entries.push(entry);
      if (vMergeEl && vMergeVal === "restart") {
        for (let c = col; c < col + colSpan; c += 1) {
          activeVertical.set(c, entry);
        }
      } else {
        for (let c = col; c < col + colSpan; c += 1) {
          activeVertical.delete(c);
        }
      }
    }
    gridRows.push(entries);
  }
  const rowHtml = gridRows
    .map((entries, rowIndex) => {
      const cellHtml = entries
        .map((entry) => {
          const attrs: string[] = [];
          if (entry.colSpan > 1) attrs.push(`colspan="${entry.colSpan}"`);
          if (entry.rowSpan > 1) attrs.push(`rowspan="${entry.rowSpan}"`);
          const innerBorders: string[] = [];
          if (insideH && rowIndex + entry.rowSpan < gridRows.length) {
            innerBorders.push(`border-bottom:${insideH}`);
          }
          if (insideV && entry.colEnd < totalColumns) {
            innerBorders.push(`border-right:${insideV}`);
          }
          // 内框线先写，单元格自身 tcBorders 后写以便覆盖
          const style = [...innerBorders, entry.style]
            .filter(Boolean)
            .join(";");
          return `<td${attrs.length ? ` ${attrs.join(" ")}` : ""} style="${style}">${entry.inner}</td>`;
        })
        .join("");
      return `<tr${rowStyles[rowIndex] ?? ""}>${cellHtml}</tr>`;
    })
    .join("");
  const colgroup = hasGrid
    ? `<colgroup>${gridWidths
        .map((width) => `<col style="width:${width}px">`)
        .join("")}</colgroup>`
    : "";
  return `<table style="${tableStyles.join(";")}">${colgroup}<tbody>${rowHtml}</tbody></table>`;
}

function collectBlocks(root: Element, ctx: HeaderFooterContext): string {
  const blocks: string[] = [];
  for (const child of Array.from(root.children)) {
    const local = child.localName;
    if (local === "p") {
      const html = renderParagraph(child, ctx);
      if (html) blocks.push(html);
    } else if (local === "tbl") {
      const html = renderHeaderTable(child, ctx);
      if (html) blocks.push(html);
    } else if (local === "AlternateContent") {
      const branch = alternateContentBranch(child);
      const html = branch ? collectBlocks(branch, ctx) : "";
      if (html) blocks.push(html);
    } else if (
      local === "sdt" ||
      local === "sdtContent" ||
      local === "txbxContent"
    ) {
      const html = collectBlocks(child, ctx);
      if (html) blocks.push(html);
    }
  }
  return blocks.join("");
}

function renderHeaderFooterXml(
  xml: string | undefined,
  ctx: HeaderFooterContext,
): string | null {
  if (!xml) return null;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return null;
    const html = collectBlocks(doc.documentElement, ctx);
    return html.trim() ? html : null;
  } catch {
    return null;
  }
}

function resolveTarget(target: string): string {
  const clean = target.replace(/^\/+/, "");
  if (clean.toLowerCase().startsWith("word/")) return clean;
  return `word/${clean.replace(/^\.\//, "")}`;
}

function parseRelationships(xml: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  for (const match of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = match[0];
    const id = readXmlTagAttr(tag, "Id");
    const target = readXmlTagAttr(tag, "Target");
    if (id && target) map.set(id, resolveTarget(target));
  }
  return map;
}

function sectionMarkerText(index: number, breakType?: string): string {
  const suffix =
    breakType === "oddPage" || breakType === "evenPage"
      ? `:${breakType}`
      : "";
  return `${DOCX_SECTION_MARKER_PREFIX}${index}${suffix}${DOCX_SECTION_MARKER_SUFFIX}`;
}

function patchPageBreakBefore(xml: string): { xml: string; changed: boolean } {
  if (!xml.includes("pageBreakBefore") && !xml.includes("<w:sectPr")) {
    return { xml, changed: false };
  }
  let changed = false;
  let sectionIndex = 0;
  const marker = '<w:r><w:br w:type="page"/></w:r>';
  const patched = xml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (block) => {
    let out = block;
    if (out.includes("pageBreakBefore")) {
      const pbb = /<w:pageBreakBefore\b[^>]*>/.exec(out)?.[0];
      const val = pbb ? readXmlTagAttr(pbb, "val") : undefined;
      if (pbb && val !== "0" && val !== "false") {
        const pPrClose = "</w:pPr>";
        const pPrEnd = out.indexOf(pPrClose);
        if (pPrEnd !== -1) {
          const insertAt = pPrEnd + pPrClose.length;
          out = out.slice(0, insertAt) + marker + out.slice(insertAt);
        } else {
          const openEnd = out.indexOf(">") + 1;
          out = out.slice(0, openEnd) + marker + out.slice(openEnd);
        }
        changed = true;
      }
    }
    // 段落属性里的分节符（非 continuous）同样另起一页，并标记下一节索引
    const pPr = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/.exec(out)?.[0];
    const sectPr = pPr
      ? /<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/.exec(pPr)?.[0]
      : undefined;
    let markerParagraph = "";
    if (sectPr) {
      const typeTag = /<w:type\b[^>]*>/.exec(sectPr)?.[0];
      const typeVal = typeTag ? readXmlTagAttr(typeTag, "val") : undefined;
      if (typeVal !== "continuous") {
        const closeIndex = out.lastIndexOf("</w:p>");
        if (closeIndex !== -1) {
          out = out.slice(0, closeIndex) + marker + out.slice(closeIndex);
        }
      }
      sectionIndex += 1;
      markerParagraph = `<w:p><w:r><w:t>${sectionMarkerText(sectionIndex, typeVal)}</w:t></w:r></w:p>`;
      changed = true;
    }
    return out + markerParagraph;
  });
  return { xml: patched, changed };
}

function twipsToPx(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.round(value / 15)
    : fallback;
}

interface PageMetrics {
  pageWidth: number;
  pageHeight: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  headerDistance: number;
  footerDistance: number;
}

function parsePageMetrics(sectPr: string): PageMetrics {
  const metrics: PageMetrics = {
    pageWidth: EMPTY_DOCX_CHROME.pageWidth,
    pageHeight: EMPTY_DOCX_CHROME.pageHeight,
    marginTop: EMPTY_DOCX_CHROME.marginTop,
    marginBottom: EMPTY_DOCX_CHROME.marginBottom,
    marginLeft: EMPTY_DOCX_CHROME.marginLeft,
    marginRight: EMPTY_DOCX_CHROME.marginRight,
    headerDistance: EMPTY_DOCX_CHROME.headerDistance,
    footerDistance: EMPTY_DOCX_CHROME.footerDistance,
  };
  const pgSz = /<w:pgSz\b[^>]*>/.exec(sectPr)?.[0];
  if (pgSz) {
    metrics.pageWidth = Math.max(
      200,
      twipsToPx(readXmlTagAttr(pgSz, "w"), metrics.pageWidth),
    );
    metrics.pageHeight = Math.max(
      200,
      twipsToPx(readXmlTagAttr(pgSz, "h"), metrics.pageHeight),
    );
  }
  const pgMar = /<w:pgMar\b[^>]*>/.exec(sectPr)?.[0];
  if (pgMar) {
    metrics.marginTop = Math.min(
      metrics.pageHeight / 2 - 20,
      twipsToPx(readXmlTagAttr(pgMar, "top"), metrics.marginTop),
    );
    metrics.marginBottom = Math.min(
      metrics.pageHeight / 2 - 20,
      twipsToPx(readXmlTagAttr(pgMar, "bottom"), metrics.marginBottom),
    );
    metrics.marginLeft = Math.min(
      metrics.pageWidth / 2 - 20,
      twipsToPx(readXmlTagAttr(pgMar, "left"), metrics.marginLeft),
    );
    metrics.marginRight = Math.min(
      metrics.pageWidth / 2 - 20,
      twipsToPx(readXmlTagAttr(pgMar, "right"), metrics.marginRight),
    );
    metrics.headerDistance = Math.min(
      metrics.marginTop,
      twipsToPx(readXmlTagAttr(pgMar, "header"), metrics.headerDistance),
    );
    metrics.footerDistance = Math.min(
      metrics.marginBottom,
      twipsToPx(readXmlTagAttr(pgMar, "footer"), metrics.footerDistance),
    );
  }
  return metrics;
}

function parseSectionNumbering(sectPr: string): {
  pageNumberStart?: number;
  pageNumberFormat?: DocxPageNumberFormat;
} {
  const pgNumTag = /<w:pgNumType\b[^>]*>/.exec(sectPr)?.[0];
  if (!pgNumTag) return {};
  const result: {
    pageNumberStart?: number;
    pageNumberFormat?: DocxPageNumberFormat;
  } = {};
  const startRaw = readXmlTagAttr(pgNumTag, "start");
  if (startRaw !== undefined) {
    const start = Number(startRaw);
    if (Number.isInteger(start) && start >= 0) {
      result.pageNumberStart = start;
    }
  }
  const fmt = readXmlTagAttr(pgNumTag, "fmt");
  const formatMap: Record<string, DocxPageNumberFormat> = {
    decimal: "decimal",
    decimalZero: "decimalZero",
    lowerRoman: "lowerRoman",
    upperRoman: "upperRoman",
    lowerLetter: "lowerLetter",
    upperLetter: "upperLetter",
    chineseCounting: "chineseCounting",
    chineseCountingThousand: "chineseCountingThousand",
    numberInDash: "numberInDash",
    decimalEnclosedCircle: "decimalEnclosedCircle",
  };
  if (fmt && formatMap[fmt]) {
    result.pageNumberFormat = formatMap[fmt];
  }
  return result;
}

export interface PreparedDocxPreview {
  arrayBuffer: ArrayBuffer;
  chrome: DocxPageChrome;
}

/** 解析页眉页脚，并在需要时预补丁 `w:pageBreakBefore` 供 mammoth 读取 */
export function prepareDocxPreview(input: ArrayBuffer): PreparedDocxPreview {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件交由 mammoth 自行报错
    return { arrayBuffer: input, chrome: EMPTY_DOCX_CHROME };
  }
  const readText = (name: string): string | undefined =>
    files[name] ? strFromU8(files[name]!) : undefined;

  const documentXml = readText("word/document.xml") ?? "";
  const styleSheet = parseDocxStyles(readText("word/styles.xml"));
  const rels = parseRelationships(
    readText("word/_rels/document.xml.rels"),
  );
  const settingsXml = readText("word/settings.xml") ?? "";
  const evenTag = /<w:evenAndOddHeaders\b[^>]*>/.exec(settingsXml)?.[0];
  const evenVal = evenTag ? readXmlTagAttr(evenTag, "val") : undefined;
  const evenAndOddHeaders =
    Boolean(evenTag) && evenVal !== "0" && evenVal !== "false";

  const renderPartCache = new Map<string, string | null>();
  const renderPart = (path: string | undefined): string | null => {
    if (!path) return null;
    if (renderPartCache.has(path)) return renderPartCache.get(path) ?? null;
    const partName = path.split("/").pop() ?? "";
    const relXml = readText(`word/_rels/${partName}.rels`);
    const partRels = new Map<string, string>();
    if (relXml) {
      for (const match of relXml.matchAll(/<Relationship\b[^>]*>/g)) {
        const id = readXmlTagAttr(match[0], "Id");
        const target = readXmlTagAttr(match[0], "Target");
        if (id && target) {
          partRels.set(id, resolvePartTarget(path, target));
        }
      }
    }
    const html = renderHeaderFooterXml(readText(path), {
      files,
      rels: partRels,
      styles: styleSheet,
    });
    renderPartCache.set(path, html);
    return html;
  };

  const sectPrList = [...documentXml.matchAll(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g)].map(
    (match) => match[0],
  );
  if (sectPrList.length === 0) sectPrList.push("");
  // 后节未声明某类页眉页脚时继承前一节（OOXML 链接到前一节语义）
  const inheritedRefs: {
    header: Record<string, string>;
    footer: Record<string, string>;
  } = { header: {}, footer: {} };
  const sections: DocxSectionChrome[] = [];
  for (const sectPr of sectPrList) {
    const ownHeader: Record<string, string> = {};
    const ownFooter: Record<string, string> = {};
    for (const match of sectPr.matchAll(/<w:(header|footer)Reference\b[^>]*>/g)) {
      const tag = match[0];
      const kind = match[1]!;
      const type = readXmlTagAttr(tag, "type") ?? "default";
      const rid = readXmlTagAttr(tag, "id");
      if (!rid) continue;
      const target = rels.get(rid);
      if (!target) continue;
      if (kind === "header") ownHeader[type] = target;
      else ownFooter[type] = target;
    }
    inheritedRefs.header = { ...inheritedRefs.header, ...ownHeader };
    inheritedRefs.footer = { ...inheritedRefs.footer, ...ownFooter };
    const numbering = parseSectionNumbering(sectPr);
    sections.push({
      headerHtml: renderPart(inheritedRefs.header.default),
      footerHtml: renderPart(inheritedRefs.footer.default),
      firstHeaderHtml: renderPart(inheritedRefs.header.first),
      firstFooterHtml: renderPart(inheritedRefs.footer.first),
      evenHeaderHtml: renderPart(inheritedRefs.header.even),
      evenFooterHtml: renderPart(inheritedRefs.footer.even),
      titlePage: /<w:titlePg\b/.test(sectPr),
      evenAndOddHeaders,
      ...parsePageMetrics(sectPr),
      ...(numbering.pageNumberStart !== undefined
        ? { pageNumberStart: numbering.pageNumberStart }
        : {}),
      ...(numbering.pageNumberFormat !== undefined
        ? { pageNumberFormat: numbering.pageNumberFormat }
        : {}),
    });
  }
  const lastSection = sections[sections.length - 1] ?? DEFAULT_SECTION_CHROME;
  const chrome: DocxPageChrome = { ...lastSection, sections };

  let arrayBuffer = input;
  const patched = patchPageBreakBefore(documentXml);
  if (patched.changed) {
    files["word/document.xml"] = strToU8(patched.xml);
    const zipped = zipSync(files);
    arrayBuffer = zipped.buffer.slice(
      zipped.byteOffset,
      zipped.byteOffset + zipped.byteLength,
    ) as ArrayBuffer;
  }
  return { arrayBuffer, chrome };
}

/** 将 mammoth 输出中的 `<hr class="docx-page-break">` 归一化为块级分页标记 */
export function normalizeDocxPageBreaks(html: string): string {
  if (!html.includes(DOCX_PAGE_BREAK_CLASS)) return html;
  const doc = new DOMParser().parseFromString(
    `<div id="docx-break-root">${html}</div>`,
    "text/html",
  );
  const root = doc.getElementById("docx-break-root");
  if (!root) return html;
  const markers = Array.from(
    root.querySelectorAll(`hr.${DOCX_PAGE_BREAK_CLASS}`),
  );
  for (const marker of markers) {
    let top: Element | null = marker.parentElement;
    while (top && top.parentElement !== root) top = top.parentElement;
    if (!top || top === root) {
      const div = doc.createElement("div");
      div.className = DOCX_PAGE_BREAK_CLASS;
      marker.replaceWith(div);
      continue;
    }
    const range = doc.createRange();
    range.setStart(top, 0);
    range.setEndBefore(marker);
    const beforeFrag = range.extractContents();
    marker.remove();
    const afterFrag = doc.createDocumentFragment();
    while (top.firstChild) afterFrag.appendChild(top.firstChild);
    const beforeClone = top.cloneNode(false) as Element;
    beforeClone.appendChild(beforeFrag);
    const afterClone = top.cloneNode(false) as Element;
    afterClone.appendChild(afterFrag);
    const breakEl = doc.createElement("div");
    breakEl.className = DOCX_PAGE_BREAK_CLASS;
    const insert = (el: Node | null) => {
      if (el) root.insertBefore(el, top);
    };
    if ((beforeClone.textContent ?? "").trim() || beforeClone.querySelector("img,table")) {
      insert(beforeClone);
    }
    insert(breakEl);
    if ((afterClone.textContent ?? "").trim() || afterClone.querySelector("img,table")) {
      insert(afterClone);
    }
    top.remove();
  }
  // 把 HTML 解析后产生的顶层裸文本包装为段落，避免分页测量遗漏
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === 3) {
      const text = node.textContent ?? "";
      if (text.trim()) {
        const p = doc.createElement("p");
        p.textContent = text;
        node.replaceWith(p);
      } else {
        node.remove();
      }
    }
  }
  return root.innerHTML;
}

/** 将节标记段落归一化为零高度分节元素（data-section-index 指向后续内容所属节） */
export function normalizeDocxSectionBreaks(html: string): string {
  if (!html.includes(DOCX_SECTION_MARKER_PREFIX)) return html;
  const doc = new DOMParser().parseFromString(
    `<div id="docx-section-root">${html}</div>`,
    "text/html",
  );
  const root = doc.getElementById("docx-section-root");
  if (!root) return html;
  const markerRe = /^\s*@@LIRI_SECTION_BREAK_(\d+)(?::([a-zA-Z]+))?@@\s*$/;
  for (const paragraph of Array.from(root.querySelectorAll("p"))) {
    const match = markerRe.exec(paragraph.textContent ?? "");
    if (!match) continue;
    const marker = doc.createElement("div");
    marker.className = DOCX_SECTION_BREAK_CLASS;
    marker.setAttribute("data-section-index", match[1]!);
    const breakType = match[2];
    if (breakType === "oddPage" || breakType === "evenPage") {
      marker.setAttribute("data-section-break-type", breakType);
    }
    paragraph.replaceWith(marker);
  }
  return root.innerHTML;
}

/** 替换页眉/页脚中的页码占位符 */
export function fillDocxPageTokens(
  html: string,
  pageNumber: number,
  totalPages: number,
  format?: DocxPageNumberFormat,
  sectionPages?: number,
): string {
  const validFormats: DocxPageNumberFormat[] = [
    "decimal",
    "decimalZero",
    "lowerRoman",
    "upperRoman",
    "lowerLetter",
    "upperLetter",
    "chineseCounting",
    "chineseCountingThousand",
    "numberInDash",
    "decimalEnclosedCircle",
  ];
  const resolveFormat = (rawFormat: string | undefined) =>
    validFormats.includes(rawFormat as DocxPageNumberFormat)
      ? (rawFormat as DocxPageNumberFormat)
      : format;
  return html
    .replace(
      /\{\{PAGE(?::([a-zA-Z]+))?\}\}/g,
      (_match: string, rawFormat: string | undefined) =>
        formatDocxPageNumber(pageNumber, resolveFormat(rawFormat)),
    )
    .replace(
      /\{\{NUMPAGES(?::([a-zA-Z]+))?\}\}/g,
      (_match: string, rawFormat: string | undefined) =>
        formatDocxPageNumber(totalPages, resolveFormat(rawFormat)),
    )
    .replace(
      /\{\{SECTIONPAGES(?::([a-zA-Z]+))?\}\}/g,
      (_match: string, rawFormat: string | undefined) =>
        formatDocxPageNumber(
          sectionPages ?? totalPages,
          resolveFormat(rawFormat),
        ),
    );
}
