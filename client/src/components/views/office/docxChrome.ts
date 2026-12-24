/**
 * DOCX 预览扩展信息（页眉 / 页脚 / 手动分页符）提取。
 *
 * mammoth 默认忽略页眉页脚与 `w:pageBreakBefore`：
 * - 从 docx 压缩包解析最后一个 sectPr 引用的页眉/页脚（支持 PAGE / NUMPAGES 域）；
 * - 将段落属性 `w:pageBreakBefore` 预补丁为分页符 run，供 mammoth 统一转换为标记；
 * - 输出可直接渲染的转义 HTML，页码以 `{{PAGE}}` / `{{NUMPAGES}}` 占位。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  attrOf,
  borderSideCss,
  childElement,
  collectStyleChain,
  findProperty,
  parseDocxStyles,
  parseParagraphStyleParts,
  readXmlTagAttr,
  resolveDocxAlign,
  resolveDocxRunStyles,
  type DocxStyleSheet,
} from "./docxStyleModel";
import {
  collectDocxBodyStyles,
  type DocxBodyParagraphStyle,
} from "./docxBodyStyle";
import {
  emuToPx,
  parseVmlShapeSize,
  type DocxBodyImageStyle,
} from "./docxImageStyle";
import { parseDocxNumbering } from "./docxNumbering";
import {
  DEFAULT_CELL_MARGINS,
  parseCellMargins,
  type CellMargins,
  type DocxBodyTableStyle,
} from "./docxTableStyle";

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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function fieldFormatSwitch(instr: string): DocxPageNumberFormat | undefined {
  const switchMatch = /\\\*\s*([A-Za-z]+)/.exec(instr);
  return switchMatch ? PAGE_NUMBER_FORMAT_MAP[switchMatch[1]!] : undefined;
}

function styleRefToken(instr: string): string | null {
  const match = /^STYLEREF\b\s+(?:"([^"]+)"|'([^']+)'|(\d+))/i.exec(
    instr.replace(/\s+/g, " ").trim(),
  );
  if (!match) return null;
  const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  if (!raw) return null;
  const key = /^\d+$/.test(raw)
    ? `level:${Number(raw)}`
    : `style:${raw.toLowerCase()}`;
  return `{{STYLEREF:${key}}}`;
}

function fieldToken(instr: string): string | null {
  const normalized = instr.replace(/\s+/g, " ").trim().toUpperCase();
  if (!normalized) return null;
  const styleRef = styleRefToken(instr);
  if (styleRef) return styleRef;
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
  if (/^SECTION(?:\s|\\|$)/.test(normalized)) return "{{SECTION}}";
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
  result: string;
  marker?: string;
}

function collectFieldResultText(el: Element): string {
  return Array.from(el.querySelectorAll("*"))
    .filter((node) => node.localName === "t")
    .map((node) => node.textContent ?? "")
    .join("");
}

/** STYLEREF/SECTION 域保留缓存结果文本作为无上下文时的回退 */
function withFieldFallback(token: string, fallback: string): string {
  const trimmed = fallback.trim();
  if (!trimmed || !/^\{\{(?:STYLEREF:|SECTION\}\})/.test(token)) return token;
  return token.replace(/\}\}$/, `|${escapeHtml(trimmed)}}}`);
}

interface HeaderFooterContext {
  files: Record<string, Uint8Array>;
  rels: Map<string, string>;
  styles: DocxStyleSheet;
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
  const unsupportedPlaceholder = (relId: string | undefined): string | null => {
    if (!relId) return null;
    const target = ctx.rels.get(relId);
    if (!target) return null;
    const ext = target.split(".").pop()?.toLowerCase() ?? "";
    if (ext === "emf" || ext === "wmf") {
      return `<span style="display:inline-block;padding:2px 6px;border:1px dashed #9ca3af;border-radius:3px;color:#6b7280;font-size:12px">${ext.toUpperCase()} 图片</span>`;
    }
    return null;
  };
  if (src) {
    const extent = descendants.find((node) => node.localName === "extent");
    const cx = extent ? Number(attrOf(extent, "cx")) : Number.NaN;
    const cy = extent ? Number(attrOf(extent, "cy")) : Number.NaN;
    const widthPx = Number.isFinite(cx) && cx > 0 ? emuToPx(cx) : undefined;
    const heightPx = Number.isFinite(cy) && cy > 0 ? emuToPx(cy) : undefined;
    parts.push(
      `<img src="${src}" alt="" style="display:inline-block;${widthPx !== undefined ? `width:${widthPx}px;` : "width:auto;"}${heightPx !== undefined ? `height:${heightPx}px;` : "height:18px;"}max-width:100%;object-fit:contain;vertical-align:middle"/>`,
    );
  } else {
    // 旧式 VML 图片：<v:shape><v:imagedata r:id="..."/>
    const imageData = descendants.find((node) => node.localName === "imagedata");
    const vmlId = imageData ? attrOf(imageData, "id") : undefined;
    const vmlSrc = mediaDataUri(ctx, vmlId);
    if (vmlSrc) {
      const shape = descendants.find((node) => node.localName === "shape");
      const size = parseVmlShapeSize(shape ? attrOf(shape, "style") : undefined);
      const widthPx = size.widthPx;
      const heightPx = size.heightPx;
      parts.push(
        `<img src="${vmlSrc}" alt="" style="display:inline-block;${widthPx !== undefined ? `width:${widthPx}px;` : "width:auto;"}${heightPx !== undefined ? `height:${heightPx}px;` : "height:18px;"}max-width:100%;object-fit:contain;vertical-align:middle"/>`,
      );
    } else {
      const placeholder = unsupportedPlaceholder(embed) ?? unsupportedPlaceholder(vmlId);
      if (placeholder) parts.push(placeholder);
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
  const align = resolveDocxAlign(pPrSources);
  const tabStops = parseTabStops(findPPr("tabs"));
  const hasTabStops = tabStops.length > 0;
  const paragraphStyles = parseParagraphStyleParts(pPrSources);
  const hasDecorativeStyle = paragraphStyles.some(
    (part) =>
      part.startsWith("border-") || part.startsWith("background-color"),
  );

  const fields: FieldState[] = [];
  const emittedTabAlignments: string[] = [];
  const runContext = { pPr, paragraphStyleChain };
  const styleForRun = (rEl: Element): string[] =>
    resolveDocxRunStyles(rEl, runContext, ctx.styles);
  const suppressed = () =>
    fields.length > 0 &&
    fields[fields.length - 1]!.phase === "result" &&
    fields[fields.length - 1]!.token !== null;
  let html = "";
  let fieldSeq = 0;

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
      const baseToken = fieldToken(instr);
      if (baseToken) {
        const token = withFieldFallback(
          baseToken,
          collectFieldResultText(el),
        );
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
        fields.push({
          instr: "",
          phase: "instr",
          token: null,
          emitted: false,
          result: "",
        });
      } else if (type === "separate" && fields.length > 0) {
        const top = fields[fields.length - 1]!;
        top.token = fieldToken(top.instr);
        top.phase = "result";
      } else if (type === "end" && fields.length > 0) {
        const top = fields.pop()!;
        const finalToken = top.token
          ? withFieldFallback(top.token, top.result)
          : null;
        if (finalToken) {
          if (top.marker) {
            html = html.split(top.marker).join(finalToken);
          } else if (!top.emitted) {
            html += finalToken;
          }
        }
      }
      return;
    }
    if (local === "t") {
      if (suppressed()) {
        fields[fields.length - 1]!.result += el.textContent ?? "";
      } else {
        html += escapeHtml(el.textContent ?? "");
      }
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
        // 域占位符在结果 run 处输出，以继承结果 run 的格式；结束后再按回退文本替换标记
        fieldSeq += 1;
        activeField.marker = `@@DOCX_FIELD_${fieldSeq}@@`;
        html += activeField.marker;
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

interface DocxListStyleMeta {
  family: "bullet" | "ordered";
  level: number;
  numId: string;
}

/**
 * 规范化样式驱动的多级列表（List Bullet 2 / List Number 3 等）：
 * mammoth 只识别段落级 `numPr/ilvl`，且要求 abstractNum 定义了对应层级；
 * 这里在转换前把样式层级补丁为同一 numId 的显式 numPr，并补齐 abstractNum 缺失层级。
 */
export function normalizeDocxStyleListHierarchy(
  documentXml: string,
  stylesXml: string | undefined,
  numberingXml: string | undefined,
): { documentXml: string; numberingXml?: string; changed: boolean } {
  if (!documentXml || !stylesXml || !numberingXml) {
    return { documentXml, numberingXml, changed: false };
  }
  const metas = new Map<string, DocxListStyleMeta>();
  for (const match of stylesXml.matchAll(
    /<w:style\b[^>]*>[\s\S]*?<\/w:style>/g,
  )) {
    const block = match[0];
    const openTag = /^<w:style\b[^>]*>/.exec(block)?.[0] ?? "";
    const styleId = readXmlTagAttr(openTag, "styleId");
    if (!styleId) continue;
    const nameTag = /<w:name\b[^>]*>/.exec(block)?.[0];
    const name = nameTag ? readXmlTagAttr(nameTag, "val") ?? "" : "";
    const bulletName = /^List\s+Bullet(?:\s+(\d+))?$/i.exec(name);
    const numberName = /^List\s+Number(?:\s+(\d+))?$/i.exec(name);
    const idMatch = /^List(Bullet|Number)(\d+)?$/i.exec(styleId);
    const family: "bullet" | "ordered" | undefined =
      bulletName || idMatch?.[1]?.toLowerCase() === "bullet"
        ? "bullet"
        : numberName || idMatch
          ? "ordered"
          : undefined;
    if (!family) continue;
    const numPr =
      /<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/.exec(block)?.[1] ?? "";
    const numIdTag = /<w:numId\b[^>]*>/.exec(numPr)?.[0];
    const numId = numIdTag ? readXmlTagAttr(numIdTag, "val") : undefined;
    if (!numId) continue;
    const ilvlTag = /<w:ilvl\b[^>]*>/.exec(numPr)?.[0];
    const explicitIlvl = ilvlTag
      ? Number(readXmlTagAttr(ilvlTag, "val"))
      : Number.NaN;
    const suffix = bulletName?.[1] ?? numberName?.[1] ?? idMatch?.[2];
    const level =
      Number.isFinite(explicitIlvl) && explicitIlvl >= 0
        ? Math.trunc(explicitIlvl)
        : suffix
          ? Math.max(0, Number(suffix) - 1)
          : 0;
    metas.set(styleId, { family, level, numId });
  }
  if (metas.size === 0) {
    return { documentXml, numberingXml, changed: false };
  }

  const maxLevels = new Map<"bullet" | "ordered", number>();
  const baseNumIds = new Map<"bullet" | "ordered", string>();
  for (const meta of metas.values()) {
    maxLevels.set(
      meta.family,
      Math.max(maxLevels.get(meta.family) ?? 0, meta.level),
    );
    if (meta.level === 0 && !baseNumIds.has(meta.family)) {
      baseNumIds.set(meta.family, meta.numId);
    }
  }
  for (const meta of metas.values()) {
    if (!baseNumIds.has(meta.family)) {
      baseNumIds.set(meta.family, meta.numId);
    }
  }

  const numToAbstract = new Map<string, string>();
  for (const match of numberingXml.matchAll(
    /<w:num\b[^>]*>[\s\S]*?<\/w:num>/g,
  )) {
    const openTag = /^<w:num\b[^>]*>/.exec(match[0])?.[0] ?? "";
    const numId = readXmlTagAttr(openTag, "numId");
    const absTag = /<w:abstractNumId\b[^>]*>/.exec(match[0])?.[0];
    const abstractId = absTag ? readXmlTagAttr(absTag, "val") : undefined;
    if (numId && abstractId) numToAbstract.set(numId, abstractId);
  }
  const abstractMaxLevels = new Map<string, number>();
  for (const [family, numId] of baseNumIds) {
    const abstractId = numToAbstract.get(numId);
    if (!abstractId) continue;
    abstractMaxLevels.set(
      abstractId,
      Math.max(
        abstractMaxLevels.get(abstractId) ?? 0,
        maxLevels.get(family) ?? 0,
      ),
    );
  }

  let numberingChanged = false;
  let patchedNumbering = numberingXml;
  if (abstractMaxLevels.size > 0) {
    patchedNumbering = numberingXml.replace(
      /<w:abstractNum\b[^>]*>[\s\S]*?<\/w:abstractNum>/g,
      (block) => {
        const openTag = /^<w:abstractNum\b[^>]*>/.exec(block)?.[0] ?? "";
        const abstractId = readXmlTagAttr(openTag, "abstractNumId");
        const maxLevel = abstractId
          ? abstractMaxLevels.get(abstractId)
          : undefined;
        if (maxLevel === undefined) return block;
        const existing = new Set<number>();
        for (const m of block.matchAll(/<w:lvl\b[^>]*>/g)) {
          const raw = readXmlTagAttr(m[0], "ilvl");
          if (raw !== undefined && Number.isFinite(Number(raw))) {
            existing.add(Number(raw));
          }
        }
        const template =
          /<w:lvl\b[^>]*\bilvl="0"[^>]*>[\s\S]*?<\/w:lvl>/.exec(block)?.[0] ??
          /<w:lvl\b[^>]*>[\s\S]*?<\/w:lvl>/.exec(block)?.[0];
        if (!template) return block;
        let appended = "";
        for (let lv = 0; lv <= maxLevel; lv += 1) {
          if (existing.has(lv)) continue;
          appended += template.replace(
            /(<w:lvl\b[^>]*\bilvl=")\d+(")/,
            `$1${lv}$2`,
          );
          numberingChanged = true;
        }
        if (!appended) return block;
        return block.replace(/<\/w:abstractNum>/, `${appended}</w:abstractNum>`);
      },
    );
  }

  let documentChanged = false;
  const patchedDocument = documentXml.replace(
    /<w:p\b[^>]*>[\s\S]*?<\/w:p>/g,
    (block) => {
      const pStyleTag = /<w:pStyle\b[^>]*>/.exec(block)?.[0];
      if (!pStyleTag) return block;
      const styleId = readXmlTagAttr(pStyleTag, "val");
      const meta = styleId ? metas.get(styleId) : undefined;
      if (!meta) return block;
      const baseNumId = baseNumIds.get(meta.family) ?? meta.numId;
      let out = block.replace(/<w:pStyle\b[^>]*\/>/, "");
      out = out.replace(/<w:numPr\b[^>]*>[\s\S]*?<\/w:numPr>/g, "");
      const numPr = `<w:numPr><w:ilvl w:val="${meta.level}"/><w:numId w:val="${baseNumId}"/></w:numPr>`;
      if (/<w:pPr\b[^>]*\/>/.test(out)) {
        out = out.replace(/<w:pPr\b[^>]*\/>/, `<w:pPr>${numPr}</w:pPr>`);
      } else if (/<w:pPr\b[^>]*>/.test(out)) {
        out = out.replace(/<\/w:pPr>/, `${numPr}</w:pPr>`);
      } else {
        out = out.replace(/^(<w:p\b[^>]*>)/, `$1<w:pPr>${numPr}</w:pPr>`);
      }
      documentChanged = true;
      return out;
    },
  );
  return {
    documentXml: patchedDocument,
    numberingXml: patchedNumbering,
    changed: documentChanged || numberingChanged,
  };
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
  /** 正文段落/run 样式（用于回填 mammoth 输出的内联样式） */
  bodyParagraphs: DocxBodyParagraphStyle[];
  /** 正文表格布局样式（列宽/合并/边框/边距/行高） */
  bodyTables: DocxBodyTableStyle[];
  /** 正文图片尺寸与浮动定位 */
  bodyImages: DocxBodyImageStyle[];
}

/** 解析页眉页脚，并在需要时预补丁 `w:pageBreakBefore` 供 mammoth 读取 */
export function prepareDocxPreview(input: ArrayBuffer): PreparedDocxPreview {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件交由 mammoth 自行报错
    return {
      arrayBuffer: input,
      chrome: EMPTY_DOCX_CHROME,
      bodyParagraphs: [],
      bodyTables: [],
      bodyImages: [],
    };
  }
  const readText = (name: string): string | undefined =>
    files[name] ? strFromU8(files[name]!) : undefined;

  const documentXml = readText("word/document.xml") ?? "";
  const styleSheet = parseDocxStyles(readText("word/styles.xml"));
  const numbering = parseDocxNumbering(
    readText("word/numbering.xml"),
    styleSheet,
  );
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
  const lists = normalizeDocxStyleListHierarchy(
    documentXml,
    readText("word/styles.xml"),
    readText("word/numbering.xml"),
  );
  const patched = patchPageBreakBefore(lists.documentXml);
  if (patched.changed || lists.changed) {
    files["word/document.xml"] = strToU8(patched.xml);
    if (lists.changed && lists.numberingXml !== undefined) {
      files["word/numbering.xml"] = strToU8(lists.numberingXml);
    }
    const zipped = zipSync(files);
    arrayBuffer = zipped.buffer.slice(
      zipped.byteOffset,
      zipped.byteOffset + zipped.byteLength,
    ) as ArrayBuffer;
  }
  const {
    paragraphs: bodyParagraphs,
    tables: bodyTables,
    images: bodyImages,
  } = collectDocxBodyStyles(documentXml, styleSheet, numbering, {
    footnotesXml: readText("word/footnotes.xml"),
    endnotesXml: readText("word/endnotes.xml"),
  });
  return { arrayBuffer, chrome, bodyParagraphs, bodyTables, bodyImages };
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

export interface DocxTokenFillContext {
  styleRefs?: ReadonlyMap<string, string>;
  sectionNumber?: number;
}

function plainHtmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** 按页累积标题文本，供 STYLEREF 域解析（key 含 heading level 与 Heading/标题 别名） */
export function collectDocxStyleRefsByPage(
  pages: readonly string[],
): Array<Map<string, string>> {
  const refs: Array<Map<string, string>> = [];
  const current = new Map<string, string>();
  const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  for (const page of pages) {
    headingRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = headingRe.exec(page)) !== null) {
      const level = Number(match[1]);
      const text = plainHtmlText(match[2] ?? "");
      if (!text) continue;
      current.set(`level:${level}`, text);
      current.set(`style:heading ${level}`, text);
      current.set(`style:heading${level}`, text);
      current.set(`style:标题 ${level}`, text);
    }
    refs.push(new Map(current));
  }
  return refs;
}

/** 替换页眉/页脚中的页码/STYLEREF/SECTION 占位符 */
export function fillDocxPageTokens(
  html: string,
  pageNumber: number,
  totalPages: number,
  format?: DocxPageNumberFormat,
  sectionPages?: number,
  context?: DocxTokenFillContext,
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
    )
    .replace(
      /\{\{STYLEREF:([^|}]+)(?:\|([^}]*))?\}\}/g,
      (_match: string, rawKey: string, fallback: string | undefined) =>
        context?.styleRefs?.get(rawKey.toLowerCase()) ?? fallback ?? "",
    )
    .replace(
      /\{\{SECTION(?:\|([^}]*))?\}\}/g,
      (_match: string, fallback: string | undefined) =>
        context?.sectionNumber !== undefined
          ? String(context.sectionNumber)
          : (fallback ?? ""),
    );
}
