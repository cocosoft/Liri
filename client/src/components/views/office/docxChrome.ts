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

export interface DocxPageChrome {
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
}

export const EMPTY_DOCX_CHROME: DocxPageChrome = {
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

function fieldToken(instr: string): string | null {
  const normalized = instr.replace(/\s+/g, " ").trim().toUpperCase();
  if (!normalized) return null;
  if (/^PAGE(?:\s|\\|$)/.test(normalized)) return "{{PAGE}}";
  if (/^NUMPAGES(?:\s|\\|$)/.test(normalized)) return "{{NUMPAGES}}";
  return null;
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

function renderDrawing(el: Element, ctx: HeaderFooterContext): string {
  const descendants = Array.from(el.querySelectorAll("*"));
  const blip = descendants.find((node) => node.localName === "blip");
  const embed = blip ? attrOf(blip, "embed") : undefined;
  const src = mediaDataUri(ctx, embed);
  if (!src) return "";
  const extent = descendants.find((node) => node.localName === "extent");
  const cy = extent ? Number(attrOf(extent, "cy")) : Number.NaN;
  const heightPx =
    Number.isFinite(cy) && cy > 0 ? Math.min(32, Math.max(12, Math.round(cy / 9525))) : 18;
  return `<img src="${src}" alt="" style="display:inline-block;height:${heightPx}px;width:auto;max-width:100%;vertical-align:middle"/>`;
}

function renderParagraph(p: Element, ctx: HeaderFooterContext): string {
  const pPr = Array.from(p.children).find((child) => child.localName === "pPr");
  const jc = pPr
    ? Array.from(pPr.children).find((child) => child.localName === "jc")
    : undefined;
  const alignRaw = jc ? attrOf(jc, "val") : undefined;
  const align =
    alignRaw === "center"
      ? "center"
      : alignRaw === "right" || alignRaw === "end"
        ? "right"
        : alignRaw === "both" || alignRaw === "distribute"
          ? "justify"
          : undefined;

  const fields: FieldState[] = [];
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
        html += token;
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
        if (top.token && !top.emitted) {
          html += top.token;
          top.emitted = true;
        }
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
      if (!suppressed()) html += "&emsp;";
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
    if (local === "r") {
      const rPr = Array.from(el.children).find(
        (child) => child.localName === "rPr",
      );
      const styles: string[] = [];
      if (rPr) {
        const children = Array.from(rPr.children);
        const find = (name: string) =>
          children.find((child) => child.localName === name) ?? null;
        if (isEnabledProp(find("b"))) styles.push("font-weight:700");
        if (isEnabledProp(find("i"))) styles.push("font-style:italic");
        const u = find("u");
        if (u && isEnabledProp(u)) styles.push("text-decoration:underline");
        if (isEnabledProp(find("strike"))) styles.push("text-decoration:line-through");
        const sz = find("sz");
        const szVal = sz ? Number(attrOf(sz, "val")) : Number.NaN;
        if (Number.isFinite(szVal) && szVal > 0) {
          styles.push(`font-size:${Math.round(szVal / 2 * (96 / 72) * 10) / 10}px`);
        }
        const color = find("color");
        const colorVal = color ? attrOf(color, "val") : undefined;
        if (colorVal && /^[0-9a-fA-F]{6}$/.test(colorVal)) {
          styles.push(`color:#${colorVal}`);
        }
      }
      const before = html.length;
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
  if (!html.trim()) return "";
  return `<div${align ? ` style="text-align:${align}"` : ""}>${html}</div>`;
}

function renderHeaderTable(tbl: Element, ctx: HeaderFooterContext): string {
  const rows = Array.from(tbl.children).filter(
    (child) => child.localName === "tr",
  );
  if (rows.length === 0) return "";
  const rowHtml = rows
    .map((tr) => {
      const cells = Array.from(tr.children).filter(
        (child) => child.localName === "tc",
      );
      const cellHtml = cells
        .map((tc) => {
          const inner = collectBlocks(tc, ctx);
          return `<td style="padding:0 4px;vertical-align:middle">${inner}</td>`;
        })
        .join("");
      return `<tr>${cellHtml}</tr>`;
    })
    .join("");
  return `<table style="width:100%;border-collapse:collapse;margin:0"><tbody>${rowHtml}</tbody></table>`;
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

function patchPageBreakBefore(xml: string): { xml: string; changed: boolean } {
  if (!xml.includes("pageBreakBefore") && !xml.includes("<w:sectPr")) {
    return { xml, changed: false };
  }
  let changed = false;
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
    // 段落属性里的分节符（非 continuous）同样另起一页
    const pPr = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/.exec(out)?.[0];
    const sectPr = pPr
      ? /<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/.exec(pPr)?.[0]
      : undefined;
    if (sectPr) {
      const typeTag = /<w:type\b[^>]*>/.exec(sectPr)?.[0];
      const typeVal = typeTag ? readXmlTagAttr(typeTag, "val") : undefined;
      if (typeVal !== "continuous") {
        const closeIndex = out.lastIndexOf("</w:p>");
        if (closeIndex !== -1) {
          out = out.slice(0, closeIndex) + marker + out.slice(closeIndex);
          changed = true;
        }
      }
    }
    return out;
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
  const rels = parseRelationships(
    readText("word/_rels/document.xml.rels"),
  );
  const sectMatches = [...documentXml.matchAll(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g)];
  const sectPr = sectMatches[sectMatches.length - 1]?.[0] ?? "";
  const titlePage = /<w:titlePg\b/.test(sectPr);
  const refs: Record<string, Record<string, string>> = {
    header: {},
    footer: {},
  };
  for (const match of sectPr.matchAll(/<w:(header|footer)Reference\b[^>]*>/g)) {
    const tag = match[0];
    const kind = match[1]!;
    const type = readXmlTagAttr(tag, "type") ?? "default";
    const rid = readXmlTagAttr(tag, "id");
    if (!rid) continue;
    const target = rels.get(rid);
    if (target) refs[kind]![type] = target;
  }
  const settingsXml = readText("word/settings.xml") ?? "";
  const evenTag = /<w:evenAndOddHeaders\b[^>]*>/.exec(settingsXml)?.[0];
  const evenVal = evenTag ? readXmlTagAttr(evenTag, "val") : undefined;
  const evenAndOddHeaders =
    Boolean(evenTag) && evenVal !== "0" && evenVal !== "false";

  const renderPart = (path: string | undefined): string | null => {
    if (!path) return null;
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
    return renderHeaderFooterXml(readText(path), {
      files,
      rels: partRels,
    });
  };

  const chrome: DocxPageChrome = {
    headerHtml: renderPart(refs.header.default),
    footerHtml: renderPart(refs.footer.default),
    firstHeaderHtml: renderPart(refs.header.first),
    firstFooterHtml: renderPart(refs.footer.first),
    evenHeaderHtml: renderPart(refs.header.even),
    evenFooterHtml: renderPart(refs.footer.even),
    titlePage,
    evenAndOddHeaders,
    ...parsePageMetrics(sectPr),
  };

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

/** 替换页眉/页脚中的页码占位符 */
export function fillDocxPageTokens(
  html: string,
  pageNumber: number,
  totalPages: number,
): string {
  return html
    .replace(/\{\{PAGE\}\}/g, String(pageNumber))
    .replace(/\{\{NUMPAGES\}\}/g, String(totalPages));
}
