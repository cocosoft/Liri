/**
 * 修复 pptx-viewer 文本框溢出裁剪（客户端预览专用，不写回磁盘）。
 *
 * pptx-viewer 把幻灯片文本渲染在固定宽高的 `foreignObject` 内并设置 `overflow:hidden`；
 * PowerPoint 对 `<a:noAutofit/>` 文本框允许文字溢出形状显示，预览中则会被裁掉最后几行。
 * 这里离屏测量每个文本容器真实内容：
 * - 横向溢出时按比例缩小字号/行距直至适配宽度（避免仅扩展高度导致横向裁字）；
 * - 纵向溢出时按内容高度增大 foreignObject 高度，并按原垂直对齐方式（top/center/bottom）
 *   平移 y，保持文字在原文本框中的视觉位置；
 * - 为字体栈补齐 CJK 回退字体（主题字体缺失时中文不落到默认字体）；
 * - 移除源文件中媒体为空导致坏图图标的 image 元素。
 */

import {
  PPTX_EDGE_SPACE_MARKER,
  PPTX_JUSTIFY_MARKER,
  PPTX_NO_WRAP_MARKER,
  PPTX_TEXT_WARP_MARKERS,
  takePptxTextWarpAdj,
} from "./pptxPreviewNormalize";

interface PptxTextWarpMatch {
  marker: string;
  mode: "archUp" | "archDown" | "wave";
  waves?: number;
}

const PPTX_WAVE_MARKERS: Array<{ marker: string; waves: number }> = [
  { marker: PPTX_TEXT_WARP_MARKERS.wave4, waves: 4 },
  { marker: PPTX_TEXT_WARP_MARKERS.wave2, waves: 2 },
  { marker: PPTX_TEXT_WARP_MARKERS.wave1, waves: 1 },
];

function detectPptxTextWarp(text: string): PptxTextWarpMatch | null {
  if (text.startsWith(PPTX_TEXT_WARP_MARKERS.archUp)) {
    return { marker: PPTX_TEXT_WARP_MARKERS.archUp, mode: "archUp" };
  }
  if (text.startsWith(PPTX_TEXT_WARP_MARKERS.archDown)) {
    return { marker: PPTX_TEXT_WARP_MARKERS.archDown, mode: "archDown" };
  }
  for (const entry of PPTX_WAVE_MARKERS) {
    if (text.startsWith(entry.marker)) {
      return { marker: entry.marker, mode: "wave", waves: entry.waves };
    }
  }
  return null;
}

/**
 * 弧形/波浪文字近似：按字符沿椭圆弧或正弦波排布并逐字切线旋转，
 * 代替 pptx-viewer 摊平后的直线，避免多枚弧形/波浪标签相互叠压。
 * 弧形的几何取自 PowerPoint 的预设变形：路径为内接于文本框的 1/2 椭圆弧，
 * 文字按自然字距沿弧长排布，adj 控制弧两端内缩角度，段落对齐决定起排位置。
 */
function renderPptxArchText(
  fo: Element,
  inner: HTMLElement,
  warp: PptxTextWarpMatch,
): boolean {
  let raw = (inner.textContent ?? "").slice(warp.marker.length);
  let adjDeg = 0;
  if (warp.mode !== "wave") {
    const decoded = takePptxTextWarpAdj(raw);
    if (decoded) {
      adjDeg = decoded.adj / 60000;
      raw = decoded.rest;
    }
  }
  raw = raw.replace(/\s+/g, " ").trim();
  if (!raw) return false;
  const width = Number(fo.getAttribute("width")) || inner.clientWidth || 200;
  const height = Number(fo.getAttribute("height")) || inner.clientHeight || 200;
  const source =
    inner.querySelector<HTMLElement>("span[style*='font-size']") ??
    inner.querySelector<HTMLElement>("span[style]");
  const computed = getComputedStyle(source ?? inner);
  const fontSizeMatch = /font-size:\s*([\d.]+)px/i.exec(
    source?.getAttribute("style") ?? "",
  );
  const fontSize =
    (fontSizeMatch ? Number(fontSizeMatch[1]) : undefined) ||
    parseFloat(computed.fontSize) ||
    16;
  const chars = Array.from(raw);
  const advances = chars.map((ch) => {
    if (/\s/.test(ch)) return fontSize * 0.35;
    return /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)
      ? fontSize
      : fontSize * 0.58;
  });
  const naturalAdvance =
    advances.reduce((sum, value) => sum + value, 0) || fontSize;
  const paragraph = inner.querySelector<HTMLElement>("p");
  const justify =
    paragraph?.style.justifyContent ||
    (paragraph ? getComputedStyle(paragraph).justifyContent : "") ||
    "flex-start";
  const align = justify === "center" ? "center" : justify === "flex-end" ? "right" : "left";
  const fontStyle = [
    `font-family: ${computed.fontFamily || "sans-serif"}`,
    `font-size: ${round2(fontSize)}px`,
    `font-weight: ${computed.fontWeight || "normal"}`,
    `font-style: ${computed.fontStyle || "normal"}`,
    `color: ${computed.color || "inherit"}`,
  ].join("; ");

  inner.setAttribute(
    "style",
    "position: relative; width: 100%; height: 100%; display: block; overflow: visible; margin: 0; padding: 0;",
  );
  // 文字沿椭圆弧排布会略超出文本框，放开 foreignObject 裁剪
  fo.setAttribute("overflow", "visible");
  inner.textContent = "";
  let cursor = 0;

  if (warp.mode === "wave") {
    const spanWidth = Math.max(10, width - Math.min(width * 0.08, 12) * 2);
    const spacingScale =
      naturalAdvance > spanWidth ? spanWidth / naturalAdvance : 1;
    const totalAdvance = naturalAdvance * spacingScale;
    const startX =
      align === "center"
        ? (width - totalAdvance) / 2
        : align === "right"
          ? Math.max(0, width - totalAdvance)
          : 0;
    const archHeight = Math.max(4, Math.min(height * 0.12, spanWidth * 0.12));
    const centerY = Math.max(height / 2, height - fontSize * 1.3);
    chars.forEach((ch, index) => {
      const advance = advances[index]! * spacingScale;
      const center = cursor + advance / 2;
      cursor += advance;
      const t = totalAdvance <= 0 ? 0.5 : center / totalAdvance;
      const waves = warp.waves ?? 1;
      const amplitude = archHeight * 0.75;
      const phase = Math.PI * 2 * waves * t;
      const x = startX + center;
      const y = centerY + amplitude * Math.sin(phase);
      const slopePerPx =
        totalAdvance <= 0
          ? 0
          : (amplitude * Math.PI * 2 * waves * Math.cos(phase)) / totalAdvance;
      const angle = round2((Math.atan(slopePerPx) * 180) / Math.PI);
      const span = (inner.namespaceURI
        ? inner.ownerDocument.createElementNS(inner.namespaceURI, "span")
        : inner.ownerDocument.createElement("span")) as HTMLElement;
      span.setAttribute(
        "style",
        `${fontStyle}; position: absolute; margin: 0; padding: 0; white-space: pre; line-height: 1; left: ${round2(x)}px; top: ${round2(y)}px; transform: translate(-50%, -50%) rotate(${angle}deg); transform-origin: center center;`,
      );
      span.textContent = ch === " " ? "\u00A0" : ch;
      inner.appendChild(span);
    });
    return true;
  }

  const rx = Math.max(1, width / 2);
  const ry = Math.max(1, height / 2);
  const inset = Math.min(
    Math.PI / 2,
    Math.max(0, (adjDeg * Math.PI) / 180),
  );
  // archUp：左→上→右（参数递增），文字顶朝椭圆外侧；archDown：左→下→右（参数递减），文字顶朝内侧
  const startT = warp.mode === "archUp" ? Math.PI + inset : Math.PI - inset;
  const endT = warp.mode === "archUp" ? Math.PI * 2 - inset : inset;
  const pathSteps = 256;
  const cumulative: number[] = [0];
  let prevX = rx * Math.cos(startT);
  let prevY = ry * Math.sin(startT);
  for (let step = 1; step <= pathSteps; step += 1) {
    const t = startT + ((endT - startT) * step) / pathSteps;
    const x = rx * Math.cos(t);
    const y = ry * Math.sin(t);
    cumulative.push(
      cumulative[step - 1]! + Math.hypot(x - prevX, y - prevY),
    );
    prevX = x;
    prevY = y;
  }
  const pathLength = cumulative[pathSteps]!;
  const spacingScale =
    naturalAdvance > pathLength && naturalAdvance > 0
      ? pathLength / naturalAdvance
      : 1;
  const totalAdvance = naturalAdvance * spacingScale;
  const startOffset =
    align === "right"
      ? pathLength - totalAdvance
      : align === "center"
        ? (pathLength - totalAdvance) / 2
        : 0;
  const paramAtDistance = (distance: number): number => {
    const clamped = Math.max(0, Math.min(pathLength, distance));
    let lo = 0;
    let hi = pathSteps;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid]! <= clamped) lo = mid;
      else hi = mid;
    }
    const segStart = cumulative[lo]!;
    const segEnd = cumulative[lo + 1]!;
    const fraction = segEnd > segStart ? (clamped - segStart) / (segEnd - segStart) : 0;
    const u = (lo + fraction) / pathSteps;
    return startT + (endT - startT) * u;
  };
  const upSign = warp.mode === "archUp" ? 1 : -1;
  const dtSign = endT > startT ? 1 : -1;
  chars.forEach((ch, index) => {
    const advance = advances[index]! * spacingScale;
    const center = cursor + advance / 2;
    cursor += advance;
    const t = paramAtDistance(startOffset + center);
    const px = rx * Math.cos(t);
    const py = ry * Math.sin(t);
    let nx = Math.cos(t) / rx;
    let ny = Math.sin(t) / ry;
    const normalLength = Math.hypot(nx, ny) || 1;
    nx /= normalLength;
    ny /= normalLength;
    // 基线落在椭圆弧上，字形视觉中心略向字顶方向偏移
    const lift = fontSize * 0.11 * upSign;
    const x = width / 2 + px + nx * lift;
    const y = height / 2 + py + ny * lift;
    const tx = -rx * Math.sin(t) * dtSign;
    const ty = ry * Math.cos(t) * dtSign;
    const angle = round2((Math.atan2(ty, tx) * 180) / Math.PI);
    const span = (inner.namespaceURI
      ? inner.ownerDocument.createElementNS(inner.namespaceURI, "span")
      : inner.ownerDocument.createElement("span")) as HTMLElement;
    span.setAttribute(
      "style",
      `${fontStyle}; position: absolute; margin: 0; padding: 0; white-space: pre; line-height: 1; left: ${round2(x)}px; top: ${round2(y)}px; transform: translate(-50%, -50%) rotate(${angle}deg); transform-origin: center center;`,
    );
    span.textContent = ch === " " ? "\u00A0" : ch;
    inner.appendChild(span);
  });
  return true;
}

const CJK_FALLBACK_FONTS = [
  '"Microsoft YaHei"',
  '"PingFang SC"',
  '"Hiragino Sans GB"',
  '"Noto Sans CJK SC"',
  '"Source Han Sans SC"',
];

const GENERIC_FONT_FAMILIES = new Set([
  "sans-serif",
  "serif",
  "monospace",
  "system-ui",
  "cursive",
  "fantasy",
]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parsePxValue(value: string): number | null {
  const match = /^(-?\d+(?:\.\d+)?)px$/i.exec(value.trim());
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function appendCjkFallback(fontFamily: string): string {
  if (!fontFamily) return fontFamily;
  if (
    /Microsoft YaHei|DengXian|PingFang|Hiragino Sans GB|Noto Sans CJK|Source Han Sans|WenQuanYi|SimSun|SimHei|Songti|STHeiti/i.test(
      fontFamily,
    )
  ) {
    return fontFamily;
  }
  const parts = fontFamily
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return fontFamily;
  const tail: string[] = [];
  while (parts.length > 0) {
    const last = parts[parts.length - 1]!;
    const normalized = last.replace(/^['"]|['"]$/g, "").toLowerCase();
    if (!GENERIC_FONT_FAMILIES.has(normalized)) break;
    tail.unshift(parts.pop()!);
  }
  // Office 默认主题里 Calibri / Calibri Light 与中文「等线」配对使用
  const fallbacks = /Calibri/i.test(fontFamily)
    ? ['"DengXian"', ...CJK_FALLBACK_FONTS]
    : CJK_FALLBACK_FONTS;
  return [...parts, ...fallbacks, ...(tail.length > 0 ? tail : ["sans-serif"])].join(
    ", ",
  );
}

function applyCjkFontFallback(rootSvg: Element): boolean {
  let changed = false;
  for (const element of Array.from(rootSvg.querySelectorAll("[style]"))) {
    const style = (element as HTMLElement).style;
    if (!style?.fontFamily) continue;
    const next = appendCjkFallback(style.fontFamily);
    if (next !== style.fontFamily) {
      style.fontFamily = next;
      changed = true;
    }
  }
  for (const element of Array.from(rootSvg.querySelectorAll("[font-family]"))) {
    const fontFamily = element.getAttribute("font-family");
    if (!fontFamily) continue;
    const next = appendCjkFallback(fontFamily);
    if (next !== fontFamily) {
      element.setAttribute("font-family", next);
      changed = true;
    }
  }
  return changed;
}

/**
 * 极窄竖排标签框（如「问题分类」胶囊）里，pptx-viewer 会给段落带上默认级别缩进
 * （margin-left:36px），当它超过框内可用宽度时段落宽度塌缩为 0，整行文字被裁掉。
 * 边距吃掉过半可用宽度时清零，让文本在窄框内按字折行（等价 PowerPoint 的竖排观感）。
 */
function clampNarrowParagraphMargins(inner: HTMLElement): boolean {
  let changed = false;
  const available = inner.clientWidth;
  if (available <= 0) return false;
  for (const child of Array.from(inner.children)) {
    if (child.localName !== "p" && child.localName !== "P") continue;
    const style = (child as HTMLElement).style;
    if (!style) continue;
    const marginLeft = parseFloat(style.marginLeft || "0") || 0;
    const marginRight = parseFloat(style.marginRight || "0") || 0;
    const consumed = marginLeft + marginRight;
    if (consumed <= 0) continue;
    if (available - consumed < Math.max(8, available * 0.5)) {
      style.margin = "0px";
      changed = true;
    }
  }
  return changed;
}

const HANGING_CLOSING_PUNCTUATION = /[、。，．；：？！）】》」』”’]$/;
const HANGING_PUNCT_CHAR = /^[、。，．；：？！）】》」』”’]$/;
const PPTX_HANG_SPAN_ATTR = "data-pptx-hang";

interface HangCharBox {
  node: Text;
  offset: number;
  ch: string;
  top: number;
  height: number;
}

function isHangSpan(el: Element): boolean {
  return el.hasAttribute(PPTX_HANG_SPAN_ATTR);
}

/** 逐字取文本节点的视口矩形（跳过已悬挂的标点 span） */
function collectHangChars(content: HTMLElement): HangCharBox[] {
  const doc = content.ownerDocument;
  const out: HangCharBox[] = [];
  const walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text;
    if (textNode.parentElement?.closest(`[${PPTX_HANG_SPAN_ATTR}]`)) {
      continue;
    }
    const value = textNode.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      if (value[i] === "\n" || value[i] === "\r") continue;
      range.setStart(textNode, i);
      range.setEnd(textNode, i + 1);
      const rects = range.getClientRects?.();
      const rect =
        rects && rects.length > 0 ? rects[0]! : range.getBoundingClientRect();
      if (!rect || !(rect.height > 0) || !Number.isFinite(rect.top)) continue;
      out.push({
        node: textNode,
        offset: i,
        ch: value[i]!,
        top: rect.top,
        height: rect.height,
      });
    }
  }
  return out;
}

function groupHangLines(chars: HangCharBox[]): HangCharBox[][] {
  const lines: HangCharBox[][] = [];
  for (const c of chars) {
    const line = lines[lines.length - 1];
    if (!line || Math.abs(c.top - line[0]!.top) > Math.max(2, c.height * 0.5)) {
      lines.push([c]);
    } else {
      line.push(c);
    }
  }
  return lines;
}

function wrapHangChar(char: HangCharBox): HTMLElement | null {
  const node = char.node;
  const parent = node.parentNode;
  if (!parent) return null;
  const value = node.nodeValue ?? "";
  const before = value.slice(0, char.offset);
  const after = value.slice(char.offset + 1);
  const doc = node.ownerDocument;
  const span = doc.createElement("span");
  span.setAttribute(PPTX_HANG_SPAN_ATTR, "1");
  // 零宽 inline-block：不参与折行宽度计算，但字形照常向右溢出（PowerPoint 的悬挂标点）
  span.style.cssText =
    "display:inline-block;width:0;overflow:visible;white-space:pre;";
  span.textContent = char.ch;
  const frag = doc.createDocumentFragment();
  if (before) frag.appendChild(doc.createTextNode(before));
  frag.appendChild(span);
  if (after) frag.appendChild(doc.createTextNode(after));
  parent.replaceChild(frag, node);
  return span;
}

function unwrapHangChar(span: HTMLElement): void {
  const parent = span.parentNode;
  if (!parent) return;
  parent.replaceChild(
    span.ownerDocument.createTextNode(span.textContent ?? ""),
    span,
  );
  parent.normalize();
}

/**
 * PowerPoint 的 hangingPunct 也作用于段落中的折行处：闭合标点可悬挂在行尾右内边距外。
 * 浏览器不允许标点悬挂，遇到「字 + 闭合标点」刚好超宽时会把前一字连同标点一起折到下一行，
 * 导致整段折行位置偏移。这里逐行检测，把落在下一行开头的候选标点改为零宽悬挂 span：
 * 若前一字因此回到上一行则保留，否则回退。
 */
function applyHangingLineEndPunctuation(inner: HTMLElement): boolean {
  if (inner.style.whiteSpace === "nowrap") return false;
  let changed = false;
  for (const child of Array.from(inner.children)) {
    if (child.localName !== "p" && child.localName !== "P") continue;
    const paragraph = child as HTMLElement;
    if (paragraph.querySelector("br")) continue;
    const spans = Array.from(paragraph.children).filter(
      (el): el is HTMLElement => el.localName === "span",
    );
    if (
      spans.some(
        (span) => span.style.display === "inline-block" && !isHangSpan(span),
      )
    ) {
      continue;
    }
    const content =
      spans.find(
        (span) => !isHangSpan(span) && span.style.display !== "inline-block",
      ) ?? paragraph;
    if (!(content.clientWidth > 0)) continue;
    const skipped = new Set<string>();
    for (let guard = 0; guard < 24; guard += 1) {
      const lines = groupHangLines(collectHangChars(content));
      if (lines.length < 2) break;
      let retry = false;
      for (let i = 0; i < lines.length - 1; i += 1) {
        const line = lines[i]!;
        const next = lines[i + 1]!;
        const prevTop = line[0]!.top;
        const key =
          line
            .slice(-6)
            .map((c) => c.ch)
            .join("") +
          "|" +
          next
            .slice(0, 4)
            .map((c) => c.ch)
            .join("");
        if (skipped.has(key)) continue;
        let target: HangCharBox | null = null;
        if (next[0] && HANGING_PUNCT_CHAR.test(next[0].ch)) {
          target = next[0];
        } else if (next[1] && HANGING_PUNCT_CHAR.test(next[1].ch)) {
          target = next[1];
        }
        if (!target) continue;
        const span = wrapHangChar(target);
        if (!span) continue;
        const spanRect = span.getBoundingClientRect();
        // 前一字需真正落在上一行且距右边界仍有少量余量：若仅因去掉标点宽度才勉强挤进
        // （不足 1px），PowerPoint 实际会整字连同标点一起折行，此时不应悬挂。
        // 两端对齐的行会被拉伸到右边界，先临时取消两端对齐量出自然行宽再判断。
        const contentRect = content.getBoundingClientRect();
        let edgeRight = spanRect.left;
        const textAlign =
          content.style.textAlign || getComputedStyle(content).textAlign || "";
        if (textAlign === "justify") {
          const previousAlign = content.style.textAlign;
          content.style.textAlign = "left";
          edgeRight = span.getBoundingClientRect().left;
          content.style.textAlign = previousAlign;
        }
        const mounted =
          edgeRight <= contentRect.right - 1 &&
          Math.abs(spanRect.top - prevTop) <= Math.max(2, target.height * 0.5);
        if (mounted) {
          changed = true;
          skipped.clear();
        } else {
          unwrapHangChar(span);
          skipped.add(key);
        }
        // DOM 变更/回退后旧的字符节点引用已失效，重新分行再继续
        retry = true;
        break;
      }
      if (!retry) break;
    }
  }
  return changed;
}

/**
 * PowerPoint 的 hangingPunct 允许段末闭合标点悬挂在文本框右内边距外：
 * 若去掉末标点后整段可单行放下，PowerPoint 不会折行，而浏览器会把末标点连同前一字折到下一行。
 * 这里识别这类段落并取消折行，居中/右对齐时按实际多出的宽度回移以保持视觉居中。
 */
/**
 * bodyPr@wrap="none" 的文本框不折行（可横向溢出并在框内按对齐方式摆放）；
 * pptx-viewer 忽略该属性，这里按零宽标记还原 nowrap 与超宽时的居中/右对齐回移。
 */
function applyNoWrapMarkedText(inner: HTMLElement): boolean {
  let found = false;
  const walker = inner.ownerDocument.createTreeWalker(
    inner,
    NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.nodeValue ?? "";
    if (!value.includes(PPTX_NO_WRAP_MARKER)) continue;
    node.nodeValue = value.split(PPTX_NO_WRAP_MARKER).join("");
    found = true;
  }
  if (!found) return false;
  inner.style.whiteSpace = "nowrap";
  for (const child of Array.from(inner.children)) {
    if (child.localName !== "p" && child.localName !== "P") continue;
    const paragraph = child as HTMLElement;
    const spans = Array.from(paragraph.children).filter(
      (el): el is HTMLElement => el.localName === "span",
    );
    const content =
      spans.find((span) => span.style.display !== "inline-block") ?? paragraph;
    const available = content.clientWidth;
    if (available <= 0) continue;
    const range = inner.ownerDocument.createRange();
    range.selectNodeContents(content);
    const width = range.getBoundingClientRect().width;
    if (!(width > available + 0.5)) continue;
    const justify =
      paragraph.style.justifyContent ||
      getComputedStyle(paragraph).justifyContent ||
      "";
    const align =
      content.style.textAlign ||
      (justify === "center"
        ? "center"
        : justify === "flex-end"
          ? "right"
          : getComputedStyle(content).textAlign || "");
    if (align === "center" || align === "right") {
      const overflow = width - available;
      const shift = align === "center" ? overflow / 2 : overflow;
      content.style.position = "relative";
      content.style.left = `${round2(-shift)}px`;
    }
  }
  return true;
}

function applyHangingTrailingPunctuation(inner: HTMLElement): boolean {
  if (inner.style.whiteSpace === "nowrap") return false;
  let changed = false;
  for (const child of Array.from(inner.children)) {
    if (child.localName !== "p" && child.localName !== "P") continue;
    const paragraph = child as HTMLElement;
    if (paragraph.querySelector("br")) continue;
    const spans = Array.from(paragraph.children).filter(
      (el): el is HTMLElement => el.localName === "span",
    );
    if (spans.some((span) => span.style.display === "inline-block")) continue;
    const text = (paragraph.textContent ?? "").trimEnd();
    if (!text || !HANGING_CLOSING_PUNCTUATION.test(text)) continue;
    const content =
      spans.find((span) => span.style.display !== "inline-block") ?? paragraph;
    const available = content.clientWidth;
    if (available <= 0) continue;
    const previousWhiteSpace = paragraph.style.whiteSpace;
    paragraph.style.whiteSpace = "nowrap";
    const measureWidth = (trimLastChar: boolean): number => {
      const range = paragraph.ownerDocument.createRange();
      range.selectNodeContents(content);
      if (trimLastChar) {
        const walker = paragraph.ownerDocument.createTreeWalker(
          content,
          NodeFilter.SHOW_TEXT,
        );
        let last: Text | null = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if ((node.nodeValue ?? "").trim().length > 0) last = node as Text;
        }
        if (!last) return 0;
        const offset = (last.nodeValue ?? "").replace(/\s+$/, "").length;
        range.setEnd(last, Math.max(0, offset - 1));
      }
      return range.getBoundingClientRect().width;
    };
    const fullWidth = measureWidth(false);
    const trimmedWidth = measureWidth(true);
    if (
      trimmedWidth <= available + 0.5 &&
      fullWidth > available + 0.5
    ) {
      const overflow = fullWidth - available;
      const align =
        content.style.textAlign || getComputedStyle(content).textAlign || "";
      if (align === "center" || align === "right") {
        const shift = align === "center" ? overflow / 2 : overflow;
        content.style.position = "relative";
        content.style.left = `${round2(-shift)}px`;
      }
      changed = true;
    } else {
      paragraph.style.whiteSpace = previousWhiteSpace;
    }
  }
  return changed;
}

/** 临时隐藏悬挂标点再测量布局溢出：悬挂字形越界不代表文本框真正溢出 */
function withoutHangSpans<T>(root: HTMLElement, measure: () => T): T {
  const spans = Array.from(
    root.querySelectorAll<HTMLElement>(`[${PPTX_HANG_SPAN_ATTR}]`),
  );
  if (spans.length === 0) return measure();
  const previous = spans.map((span) => span.style.display);
  for (const span of spans) span.style.display = "none";
  try {
    return measure();
  } finally {
    spans.forEach((span, index) => {
      span.style.display = previous[index] ?? "";
    });
  }
}

function scaleTextStyles(inner: HTMLElement, factor: number): boolean {
  let changed = false;
  const elements: HTMLElement[] = [inner];
  for (const element of Array.from(inner.querySelectorAll<HTMLElement>("*"))) {
    elements.push(element);
  }
  for (const element of elements) {
    const style = element.style;
    if (!style) continue;
    const fontSize = parsePxValue(style.fontSize);
    if (fontSize !== null) {
      style.fontSize = `${round2(Math.max(4, fontSize * factor))}px`;
      changed = true;
    }
    const lineHeightPx = parsePxValue(style.lineHeight);
    if (lineHeightPx !== null) {
      style.lineHeight = `${round2(Math.max(4, lineHeightPx * factor))}px`;
      changed = true;
    } else if (style.lineHeight) {
      const unitless = Number(style.lineHeight);
      if (Number.isFinite(unitless) && unitless > 0) {
        style.lineHeight = String(round2(Math.max(0.5, unitless * factor)));
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * pptx-viewer 仅在段落有显式行距时设置 line-height；缺省时落到浏览器 normal
 * （中文/英文字体常为 1.5em 左右），比 PowerPoint 单倍行距（1.2em）更松，
 * 多行文本会撑高换行/溢出。这里为未设置行距的段补 line-height: 1.2。
 */
function applyDefaultParagraphLineHeight(inner: HTMLElement): boolean {
  let changed = false;
  const paragraphs: HTMLElement[] = [];
  for (const child of Array.from(inner.children)) {
    if (child.localName === "p" || child.localName === "P") {
      paragraphs.push(child as HTMLElement);
    }
  }
  // 表格渲染为一个整体 <table>，单元格段落同样需要 PowerPoint 单倍行距（1.2em），
  // 否则浏览器 normal（约 1.4em）会把表格行撑高、与 PowerPoint 行高不符
  for (const paragraph of Array.from(
    inner.querySelectorAll<HTMLElement>("td p, th p"),
  )) {
    paragraphs.push(paragraph);
  }
  for (const paragraph of paragraphs) {
    if (paragraph.style.lineHeight) continue;
    paragraph.style.lineHeight = "1.2";
    changed = true;
  }
  return changed;
}

/**
 * pptx-viewer 把段落对齐写成 `<p>` 的 flex justify-content，但内容 span 设了 flex:1
 * 且自身没有 text-align：整行文字始终从左侧开始，居中/右对齐失效。
 * 这里把 justify-content 折算为内容 span 的 text-align；两端对齐由预处理阶段
 * 写入的零宽标记恢复（标记本身在此剥离）。
 */
function applyParagraphTextAlign(inner: HTMLElement): boolean {
  let changed = false;
  for (const child of Array.from(inner.children)) {
    if (child.localName !== "p" && child.localName !== "P") continue;
    const paragraph = child as HTMLElement;
    let justified = false;
    const walker = inner.ownerDocument.createTreeWalker(
      paragraph,
      NodeFilter.SHOW_TEXT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? "";
      if (!text.includes(PPTX_JUSTIFY_MARKER)) continue;
      node.nodeValue = text.split(PPTX_JUSTIFY_MARKER).join("");
      justified = true;
      changed = true;
    }
    const justify =
      paragraph.style.justifyContent ||
      getComputedStyle(paragraph).justifyContent;
    const textAlign =
      justify === "center"
        ? "center"
        : justify === "flex-end"
          ? "right"
          : justified
            ? "justify"
            : null;
    if (!textAlign) continue;
    for (const span of Array.from(paragraph.children)) {
      if (span.localName !== "span") continue;
      const content = span as HTMLElement;
      if (content.style.display === "inline-block") continue;
      if (content.style.textAlign === textAlign) continue;
      content.style.textAlign = textAlign;
      changed = true;
    }
  }
  return changed;
}

/**
 * pptx-viewer 的项目符号 span 既不继承字号也不继承文字颜色（未设置 buSzPct/buClr 时），
 * 大字号标题的箭头/圆点符号会变成默认黑色小字。这里按同段首个 run 补上字号与颜色。
 */
function syncBulletStyles(inner: HTMLElement): boolean {
  let changed = false;
  for (const child of Array.from(inner.children)) {
    if (child.localName !== "p" && child.localName !== "P") continue;
    const paragraph = child as HTMLElement;
    const spans = Array.from(paragraph.children).filter(
      (el): el is HTMLElement => el.localName === "span",
    );
    const bullet = spans.find((span) => span.style.display === "inline-block");
    const content = spans.find((span) => span.style.display !== "inline-block");
    if (!bullet || !content) continue;
    const run = content.querySelector<HTMLElement>("span[style]") ?? content;
    const computed = getComputedStyle(run);
    if (!bullet.style.fontSize && computed.fontSize) {
      bullet.style.fontSize = computed.fontSize;
      changed = true;
    }
    if (!bullet.style.color && computed.color) {
      bullet.style.color = computed.color;
      changed = true;
    }
  }
  return changed;
}

/** 把预处理阶段保护文本首尾空格的占位符还原为普通空格 */
function restoreEdgeSpaceMarkers(rootSvg: Element): boolean {
  let changed = false;
  const walker = rootSvg.ownerDocument.createTreeWalker(
    rootSvg,
    NodeFilter.SHOW_TEXT,
  );
  for (
    let node = walker.nextNode();
    node;
    node = walker.nextNode()
  ) {
    const text = node.nodeValue ?? "";
    if (!text.includes(PPTX_EDGE_SPACE_MARKER)) continue;
    node.nodeValue = text.split(PPTX_EDGE_SPACE_MARKER).join(" ");
    changed = true;
  }
  return changed;
}

/** 按内容实际尺寸修复 SVG 中的文本溢出、补 CJK 字体回退；无需修复时原样返回 */
export function fitPptxSvgTextOverflow(svg: string): string {
  if (
    typeof document === "undefined" ||
    !/(?:foreignObject|<image\b)/i.test(svg)
  ) {
    return svg;
  }
  const host = document.createElement("div");
  host.style.cssText =
    "position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;";
  host.style.width = "1280px";
  host.innerHTML = svg;
  const initialSvg = host.querySelector("svg");
  if (!initialSvg) return svg;
  const viewBox = (initialSvg.getAttribute("viewBox") ?? "")
    .split(/[\s,]+/)
    .map(Number);
  const slideWidth =
    viewBox.length === 4 && Number.isFinite(viewBox[2]) && viewBox[2] > 0
      ? viewBox[2]
      : 1280;
  if (slideWidth !== 1280) host.style.width = `${slideWidth}px`;
  document.body.appendChild(host);
  let changed = false;
  try {
    const rootSvg = host.querySelector("svg");
    if (!rootSvg) return svg;
    // 源 PPTX 中媒体文件为空（如 0 字节 jpeg）时内联得到空 data URI，移除该 image 避免显示破图图标
    for (const image of Array.from(rootSvg.querySelectorAll("image"))) {
      // PowerPoint 把图片拉伸到形状外框；pptx-viewer 用 xMidYMid meet 按原图比例内缩居中，
      // 图片固有比例与形状外框不符时（如横幅箭头图）会明显变窄、文字露出底色。
      if (image.getAttribute("preserveAspectRatio") === "xMidYMid meet") {
        image.setAttribute("preserveAspectRatio", "none");
        changed = true;
      }
      const href =
        Array.from(image.attributes).find((attr) => attr.localName === "href")
          ?.value ?? "";
      if (!href.trim() || /^data:[^,]*,\s*$/.test(href)) {
        image.remove();
        changed = true;
      }
    }
    if (applyCjkFontFallback(rootSvg)) changed = true;
    if (restoreEdgeSpaceMarkers(rootSvg)) changed = true;
    for (const fo of Array.from(
      rootSvg.querySelectorAll("foreignObject"),
    )) {
      const inner = fo.firstElementChild;
      if (!(inner instanceof HTMLElement) || inner.localName !== "div") {
        continue;
      }
      if (applyNoWrapMarkedText(inner)) changed = true;
      const rawText = inner.textContent ?? "";
      const textWarp = detectPptxTextWarp(rawText);
      if (textWarp) {
        if (renderPptxArchText(fo, inner, textWarp)) changed = true;
        continue;
      }
      if (!rawText.trim()) continue;
      if (applyParagraphTextAlign(inner)) changed = true;
      if (applyDefaultParagraphLineHeight(inner)) changed = true;
      if (syncBulletStyles(inner)) changed = true;
      if (clampNarrowParagraphMargins(inner)) changed = true;
      if (applyHangingLineEndPunctuation(inner)) changed = true;
      if (applyHangingTrailingPunctuation(inner)) changed = true;
      const originalHeight = inner.clientHeight;
      if (originalHeight <= 0) continue;
      // 浏览器整数像素取整会带来 ≤1px 的假溢出；对该量级缩字会改变折行位置、偏离真值
      const overflowTolerance = 1.5;
      // 横向溢出：按宽度比例缩小字号/行距（迭代直至适配），而不是只扩展高度
      let narrowGuard = 0;
      while (inner.style.whiteSpace !== "nowrap" && narrowGuard < 6) {
        const scrollWidth = withoutHangSpans(inner, () => inner.scrollWidth);
        if (!(inner.clientWidth > 0) || scrollWidth <= inner.clientWidth + overflowTolerance) {
          break;
        }
        const ratio = inner.clientWidth / scrollWidth;
        const factor = Math.min(0.98, Math.max(0.5, ratio * 0.98));
        if (!scaleTextStyles(inner, factor)) break;
        changed = true;
        narrowGuard += 1;
      }
      const justify =
        inner.style.justifyContent ||
        getComputedStyle(inner).justifyContent ||
        "flex-start";
      const prevJustify = inner.style.justifyContent;
      // 居中/底部对齐时 scrollHeight 只反映单侧溢出，先临时改为顶对齐测完整内容高度
      const measureContentHeight = (): number =>
        withoutHangSpans(inner, () => {
          inner.style.justifyContent = "flex-start";
          const height = inner.scrollHeight;
          inner.style.justifyContent = prevJustify;
          return height;
        });
      let contentHeight = measureContentHeight();
      if (contentHeight <= originalHeight + overflowTolerance) continue;
      // PowerPoint 对 noAutofit 文本框允许行框略微溢出（常见约半行）：
      // 不足一行 80% 的超出不缩字，缩字会让每行放下更多字、改变折行位置（反而偏离真值），
      // 直接扩高更接近真值。
      const firstBlock = inner.firstElementChild as HTMLElement | null;
      const firstLineHeight = firstBlock
        ? parseFloat(getComputedStyle(firstBlock).lineHeight)
        : 0;
      const looksLikeExtraLine =
        (justify === "center" || justify === "flex-end") &&
        (!(firstLineHeight > 0) ||
          contentHeight - originalHeight > firstLineHeight * 0.8);
      // 浏览器缺少 PowerPoint 的 CJK 标点压缩/悬挂，可能多折一行把文字撑出带底色的形状。
      // 先最多轻微缩字 ~9% 尝试在原框内放下（远比把白字溢出到形状外更接近真值）。
      if (looksLikeExtraLine) {
        for (
          let attempt = 0;
          attempt < 3 && contentHeight > originalHeight + overflowTolerance;
          attempt += 1
        ) {
          if (!scaleTextStyles(inner, 0.97)) break;
          changed = true;
          contentHeight = measureContentHeight();
        }
      }
      if (contentHeight <= originalHeight + overflowTolerance) continue;
      const heightAttr = Number(fo.getAttribute("height"));
      if (!Number.isFinite(heightAttr) || heightAttr <= 0) continue;
      const delta = contentHeight - originalHeight;
      fo.setAttribute("height", String(round2(heightAttr + delta)));
      const shiftY =
        justify === "center" ? delta / 2 : justify === "flex-end" ? delta : 0;
      if (shiftY > 0) {
        const prevY = Number(fo.getAttribute("y") ?? "0") || 0;
        fo.setAttribute("y", String(round2(prevY - shiftY)));
      }
      changed = true;
    }
    return changed ? rootSvg.outerHTML : svg;
  } finally {
    host.remove();
  }
}
