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
  titlePage: boolean;
}

export const EMPTY_DOCX_CHROME: DocxPageChrome = {
  headerHtml: null,
  footerHtml: null,
  firstHeaderHtml: null,
  firstFooterHtml: null,
  titlePage: false,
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

function renderParagraph(p: Element): string {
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

function collectParagraphs(root: Element, out: string[]): void {
  for (const child of Array.from(root.children)) {
    const local = child.localName;
    if (local === "p") {
      const html = renderParagraph(child);
      if (html) out.push(html);
    } else if (
      local === "tbl" ||
      local === "tr" ||
      local === "tc" ||
      local === "sdt" ||
      local === "sdtContent" ||
      local === "txbxContent"
    ) {
      collectParagraphs(child, out);
    }
  }
}

function renderHeaderFooterXml(xml: string | undefined): string | null {
  if (!xml) return null;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return null;
    const blocks: string[] = [];
    collectParagraphs(doc.documentElement, blocks);
    return blocks.length > 0 ? blocks.join("") : null;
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
  if (!xml.includes("pageBreakBefore")) return { xml, changed: false };
  let changed = false;
  const patched = xml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (block) => {
    if (!block.includes("pageBreakBefore")) return block;
    const pbb = /<w:pageBreakBefore\b[^>]*>/.exec(block)?.[0];
    if (!pbb) return block;
    const val = readXmlTagAttr(pbb, "val");
    if (val === "0" || val === "false") return block;
    const marker = '<w:r><w:br w:type="page"/></w:r>';
    const pPrClose = "</w:pPr>";
    const pPrEnd = block.indexOf(pPrClose);
    if (pPrEnd !== -1) {
      changed = true;
      const insertAt = pPrEnd + pPrClose.length;
      return block.slice(0, insertAt) + marker + block.slice(insertAt);
    }
    const openEnd = block.indexOf(">") + 1;
    changed = true;
    return block.slice(0, openEnd) + marker + block.slice(openEnd);
  });
  return { xml: patched, changed };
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
  const renderPart = (path: string | undefined) =>
    path ? renderHeaderFooterXml(readText(path)) : null;

  const chrome: DocxPageChrome = {
    headerHtml: renderPart(refs.header.default),
    footerHtml: renderPart(refs.footer.default),
    firstHeaderHtml: renderPart(refs.header.first),
    firstFooterHtml: renderPart(refs.footer.first),
    titlePage,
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
