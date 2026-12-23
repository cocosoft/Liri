/**
 * DOCX 正文样式回填：mammoth 只输出语义标签，正文直接格式（颜色/字体/字号/段距/缩进/边框等）
 * 会丢失。这里从 word/document.xml 解析段落与 run 的完整样式，换算为内联 CSS 后按文本内容
 * 对齐回填到 mammoth 生成的 HTML 上。
 */
import {
  attrOf,
  childElement,
  collectStyleChain,
  paragraphPropertySources,
  parseParagraphStyleParts,
  resolveDocxAlign,
  resolveDocxRunStyles,
  type DocxStyleDef,
  type DocxStyleSheet,
} from "./docxStyleModel";
import {
  buildDocxBodyTableStyle,
  type DocxBodyTableStyle,
} from "./docxTableStyle";
import {
  parseDocxImageElement,
  type DocxBodyImageStyle,
} from "./docxImageStyle";
import {
  createDocxNumberingState,
  resolveDocxListMarker,
  type DocxListMarker,
  type DocxNumberingModel,
  type DocxNumberingState,
} from "./docxNumbering";

export interface DocxBodyStyles {
  paragraphs: DocxBodyParagraphStyle[];
  tables: DocxBodyTableStyle[];
  images: DocxBodyImageStyle[];
}

export interface DocxBodyCollectOptions {
  footnotesXml?: string;
  endnotesXml?: string;
}

export interface DocxBodyRunSegment {
  text: string;
  css: string;
}

export interface DocxBodyParagraphStyle {
  /** 段落纯文本（用于与 mammoth 输出段落对齐） */
  text: string;
  /** 段落级内联 CSS（对齐/段前段后/行距/缩进/边框/底纹） */
  css: string;
  /** run 级内联 CSS 片段（颜色/字体/字号/上下标/高亮等） */
  runs: DocxBodyRunSegment[];
  /** 编号列表标记（来自 numbering.xml，仅编号段落存在） */
  list?: DocxListMarker;
}

const SKIP_PARAGRAPH_SUBTREES = new Set([
  "txbxContent",
  "del",
  "moveFrom",
  "pPr",
  "rPr",
  "sectPr",
]);

function readRunText(el: Element): string {
  let out = "";
  for (const child of Array.from(el.children)) {
    const local = child.localName;
    if (local === "t") {
      out += child.textContent ?? "";
    } else if (local === "tab") {
      out += "\t";
    } else if (local === "noBreakHyphen") {
      out += "\u2011";
    } else if (local === "softHyphen") {
      out += "\u00AD";
    } else if (
      local === "br" ||
      local === "cr" ||
      local === "rPr" ||
      local === "drawing" ||
      local === "pict" ||
      local === "instrText" ||
      local === "fldChar" ||
      local === "sym"
    ) {
      continue;
    } else {
      out += readRunText(child);
    }
  }
  return out;
}

function collectParagraphRuns(
  el: Element,
  ctx: {
    pPr: Element | undefined;
    paragraphStyleChain: DocxStyleDef[];
    styles: DocxStyleSheet;
  },
  segments: DocxBodyRunSegment[],
): void {
  for (const child of Array.from(el.children)) {
    const local = child.localName;
    if (SKIP_PARAGRAPH_SUBTREES.has(local)) continue;
    if (local === "p") continue;
    if (local === "r") {
      const text = readRunText(child);
      if (!text) continue;
      const css = resolveDocxRunStyles(child, ctx, ctx.styles).join(";");
      const last = segments[segments.length - 1];
      if (last && last.css === css) last.text += text;
      else segments.push({ text, css });
      continue;
    }
    collectParagraphRuns(child, ctx, segments);
  }
}

function buildParagraphStyle(
  p: Element,
  styles: DocxStyleSheet,
  numbering?: DocxNumberingModel,
  listState?: DocxNumberingState,
): DocxBodyParagraphStyle {
  const pPr = childElement(p, "pPr");
  const pStyleEl = childElement(pPr, "pStyle");
  const paragraphStyleChain = collectStyleChain(
    pStyleEl ? attrOf(pStyleEl, "val") : undefined,
    styles.paragraphStyles,
  );
  const pPrSources = paragraphPropertySources(pPr, paragraphStyleChain, styles);
  const align = resolveDocxAlign(pPrSources);
  const cssParts = parseParagraphStyleParts(pPrSources);
  if (align) cssParts.unshift(`text-align:${align}`);
  const runs: DocxBodyRunSegment[] = [];
  collectParagraphRuns(p, { pPr, paragraphStyleChain, styles }, runs);
  const list =
    numbering && listState
      ? resolveDocxListMarker(pPrSources, numbering, listState)
      : undefined;
  return {
    text: runs.map((run) => run.text).join(""),
    css: cssParts.join(";"),
    runs,
    ...(list ? { list } : {}),
  };
}

function collectParagraphImages(
  el: Element,
  images: DocxBodyImageStyle[],
): void {
  for (const child of Array.from(el.children)) {
    const local = child.localName;
    if (SKIP_PARAGRAPH_SUBTREES.has(local)) continue;
    if (local === "drawing" || local === "pict") {
      const image = parseDocxImageElement(child);
      if (image) images.push(image);
      continue;
    }
    if (local === "AlternateContent") {
      const branch =
        Array.from(child.children).find((c) => c.localName === "Choice") ??
        Array.from(child.children).find((c) => c.localName === "Fallback");
      if (branch) collectParagraphImages(branch, images);
      continue;
    }
    collectParagraphImages(child, images);
  }
}

interface DocxNoteRef {
  type: "footnote" | "endnote";
  id: string;
}

function collectNoteReferences(el: Element, refs: DocxNoteRef[]): void {
  for (const child of Array.from(el.children)) {
    const local = child.localName;
    if (SKIP_PARAGRAPH_SUBTREES.has(local)) continue;
    if (local === "footnoteReference" || local === "endnoteReference") {
      const id = attrOf(child, "id");
      if (id) {
        refs.push({
          type: local === "footnoteReference" ? "footnote" : "endnote",
          id,
        });
      }
      continue;
    }
    if (local === "AlternateContent") continue;
    collectNoteReferences(child, refs);
  }
}

function parseNoteParagraphs(
  xml: string | undefined,
  tagName: "footnote" | "endnote",
): Map<string, Element[]> {
  const map = new Map<string, Element[]>();
  if (!xml) return map;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return map;
    for (const noteEl of Array.from(
      doc.getElementsByTagNameNS("*", tagName),
    )) {
      const id = attrOf(noteEl, "id");
      if (id === undefined) continue;
      const paragraphs = Array.from(noteEl.children).filter(
        (child) => child.localName === "p",
      );
      map.set(id, paragraphs);
    }
  } catch {
    // @ignore-catch — 脚注/尾注 XML 损坏时忽略其样式，不影响正文
  }
  return map;
}

/** 按文档顺序提取正文段落/run、表格布局与图片布局样式 */
export function collectDocxBodyStyles(
  documentXml: string,
  styles: DocxStyleSheet,
  numbering?: DocxNumberingModel,
  options?: DocxBodyCollectOptions,
): DocxBodyStyles {
  if (!documentXml) return { paragraphs: [], tables: [], images: [] };
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(documentXml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) {
      return { paragraphs: [], tables: [], images: [] };
    }
  } catch {
    // @ignore-catch — document.xml 解析失败时不回填正文样式，不影响基础预览
    return { paragraphs: [], tables: [], images: [] };
  }
  const body =
    doc.getElementsByTagNameNS("*", "body")[0] ?? doc.documentElement;
  if (!body) return { paragraphs: [], tables: [], images: [] };
  const paragraphs: DocxBodyParagraphStyle[] = [];
  const tables: DocxBodyTableStyle[] = [];
  const images: DocxBodyImageStyle[] = [];
  const noteRefs: DocxNoteRef[] = [];
  const listState = createDocxNumberingState();
  const visit = (el: Element): void => {
    for (const child of Array.from(el.children)) {
      const local = child.localName;
      if (SKIP_PARAGRAPH_SUBTREES.has(local)) continue;
      if (local === "p") {
        paragraphs.push(
          buildParagraphStyle(child, styles, numbering, listState),
        );
        collectParagraphImages(child, images);
        collectNoteReferences(child, noteRefs);
        continue;
      }
      if (local === "tbl") {
        tables.push(buildDocxBodyTableStyle(child, styles));
      }
      visit(child);
    }
  };
  visit(body);
  // mammoth 在正文之后按引用顺序输出脚注/尾注内容 ⇒ 追加同序段落样式供回填
  if (noteRefs.length > 0 && options) {
    const footnoteMap = parseNoteParagraphs(options.footnotesXml, "footnote");
    const endnoteMap = parseNoteParagraphs(options.endnotesXml, "endnote");
    for (const ref of noteRefs) {
      const noteParagraphs = (
        ref.type === "footnote" ? footnoteMap : endnoteMap
      ).get(ref.id);
      if (!noteParagraphs) continue;
      for (const noteP of noteParagraphs) {
        paragraphs.push(buildParagraphStyle(noteP, styles));
      }
    }
  }
  return { paragraphs, tables, images };
}

/** 按文档顺序提取正文段落/run 的样式（供 `applyDocxBodyStyles` 回填） */
export function collectDocxBodyParagraphs(
  documentXml: string,
  styles: DocxStyleSheet,
): DocxBodyParagraphStyle[] {
  return collectDocxBodyStyles(documentXml, styles).paragraphs;
}

const BLOCK_SELECTOR = "p,h1,h2,h3,h4,h5,h6,blockquote,li";
const NESTED_BLOCK_SELECTOR = `${BLOCK_SELECTOR},ul,ol,table`;

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** mammoth 生成的脚注/尾注/批注引用与回链锚点（不计入段落文本与 run 偏移） */
function isReferenceMarker(el: Element): boolean {
  if (el.localName !== "a") return false;
  const href = el.getAttribute("href") ?? "";
  return (
    href.startsWith("#footnote-") ||
    href.startsWith("#endnote-") ||
    href.startsWith("#comment-")
  );
}

/** 段落自身文本（跳过嵌套列表/段落/表格与引用标记，避免把子块文字算进父块） */
function ownText(el: Element): string {
  let out = "";
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as Element;
    if (
      child !== el &&
      (child.matches(NESTED_BLOCK_SELECTOR) || isReferenceMarker(child))
    ) {
      return;
    }
    for (const grand of Array.from(child.childNodes)) walk(grand);
  };
  for (const child of Array.from(el.childNodes)) walk(child);
  return out;
}

function appendStyle(el: Element, css: string): void {
  if (!css) return;
  const existing = el.getAttribute("style");
  el.setAttribute(
    "style",
    existing ? `${existing.replace(/;?\s*$/, ";")}${css}` : css,
  );
}

function applyRunStyles(
  doc: Document,
  block: Element,
  para: DocxBodyParagraphStyle,
): void {
  const ranges: Array<{ start: number; end: number; css: string }> = [];
  let cursor = 0;
  for (const run of para.runs) {
    const len = run.text.length;
    ranges.push({ start: cursor, end: cursor + len, css: run.css });
    cursor += len;
  }
  if (cursor === 0) return;

  const textNodes: Text[] = [];
  const collectText = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        textNodes.push(child as Text);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      if (el.matches(NESTED_BLOCK_SELECTOR) || isReferenceMarker(el)) {
        continue;
      }
      collectText(el);
    }
  };
  collectText(block);

  let offset = 0;
  for (const textNode of textNodes) {
    const value = textNode.nodeValue ?? "";
    const nodeStart = offset;
    const nodeEnd = offset + value.length;
    offset = nodeEnd;
    if (!value) continue;
    const overlaps = ranges.filter(
      (range) => range.end > nodeStart && range.start < nodeEnd,
    );
    if (overlaps.length === 0 || overlaps.every((range) => !range.css)) {
      continue;
    }
    const frag = doc.createDocumentFragment();
    for (const range of overlaps) {
      const from = Math.max(nodeStart, range.start) - nodeStart;
      const to = Math.min(nodeEnd, range.end) - nodeStart;
      if (to <= from) continue;
      const piece = value.slice(from, to);
      if (range.css) {
        const span = doc.createElement("span");
        span.setAttribute("style", range.css);
        span.textContent = piece;
        frag.appendChild(span);
      } else {
        frag.appendChild(doc.createTextNode(piece));
      }
    }
    textNode.replaceWith(frag);
  }
}

/** 把正文段落/run 样式回填到 mammoth 生成的 HTML 片段 */
export function applyDocxBodyStyles(
  html: string,
  paragraphs: readonly DocxBodyParagraphStyle[],
): string {
  if (!html || paragraphs.length === 0) return html;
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
  const blocks = Array.from(body.querySelectorAll(BLOCK_SELECTOR));
  let xmlIndex = 0;
  for (const block of blocks) {
    const htmlText = ownText(block);
    if (!htmlText.trim()) continue;
    let match = -1;
    let exact = false;
    const limit = Math.min(paragraphs.length, xmlIndex + 12);
    for (let j = xmlIndex; j < limit; j += 1) {
      if (paragraphs[j]!.text === htmlText) {
        match = j;
        exact = true;
        break;
      }
    }
    if (match === -1) {
      const norm = normalizeText(htmlText);
      for (let j = xmlIndex; j < limit; j += 1) {
        if (normalizeText(paragraphs[j]!.text) === norm) {
          match = j;
          break;
        }
      }
    }
    if (match === -1) continue;
    xmlIndex = match + 1;
    const para = paragraphs[match]!;
    appendStyle(block, para.css);
    if (block.tagName === "LI" && para.list) {
      if (para.list.listStyleType) {
        appendStyle(block, `list-style-type:${para.list.listStyleType}`);
      }
      if (para.list.ordered && para.list.ordinal !== undefined) {
        block.setAttribute("value", String(para.list.ordinal));
      }
    }
    if (exact && para.runs.some((run) => run.css)) {
      applyRunStyles(doc, block, para);
    }
  }
  return body.innerHTML;
}
