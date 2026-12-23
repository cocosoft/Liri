/**
 * PPTX 幻灯片文本搜索辅助：
 * - `extractSlideTexts`：从渲染后的 SVG 字符串提取可搜索文本；
 * - `collectPptxMatchSlides`：按匹配顺序返回命中所在幻灯片下标（重复出现按多次计）；
 * - `countMatchesBySlide`：统计每页命中数，用于缩略图角标。
 */
import {
  findMatchRanges,
  type SearchMatchOptions,
} from "../../ChatArea/pdfSearch";

export function extractSlideTexts(slides: string[]): string[] {
  return slides.map((svg) =>
    svg
      .replace(/<(style|script|title|desc)[\s\S]*?<\/\1>/gi, " ")
      // 标签替换为空格：避免相邻 text/tspan/div 文本拼接后丧失词边界
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

export function collectPptxMatchSlides(
  slideTexts: string[],
  query: string,
  options?: SearchMatchOptions,
): number[] {
  const slides: number[] = [];
  slideTexts.forEach((text, slideIndex) => {
    const count = findMatchRanges(text, query, options).length;
    for (let i = 0; i < count; i += 1) slides.push(slideIndex);
  });
  return slides;
}

export function countMatchesBySlide(
  matchSlides: number[],
  slideCount: number,
): number[] {
  const counts = Array.from({ length: slideCount }, () => 0);
  for (const slideIndex of matchSlides) {
    if (slideIndex >= 0 && slideIndex < slideCount) counts[slideIndex] += 1;
  }
  return counts;
}

function findSvgTextNamespace(node: Node): string | null {
  let parent = node.parentNode;
  while (parent && parent.nodeType === 1) {
    const el = parent as Element;
    const ns = el.namespaceURI ?? "";
    if (ns.endsWith("/2000/svg")) {
      return el.localName === "text" || el.localName === "tspan" ? ns : null;
    }
    if (ns.endsWith("/1999/xhtml")) return null;
    parent = parent.parentNode;
  }
  return null;
}

function createSlideHighlightNode(
  doc: Document,
  text: string,
  svgNamespace: string | null,
  htmlNamespace: string | null,
  active: boolean,
): Node {
  const className = active
    ? "pptx-search-mark pptx-search-mark-active"
    : "pptx-search-mark";
  if (svgNamespace) {
    const tspan = doc.createElementNS(svgNamespace, "tspan");
    tspan.setAttribute("class", className);
    tspan.setAttribute(
      "style",
      active
        ? "paint-order:stroke;stroke:#fb923c;stroke-width:5px"
        : "paint-order:stroke;stroke:#fde047;stroke-width:4px",
    );
    tspan.textContent = text;
    return tspan;
  }
  const mark = htmlNamespace
    ? doc.createElementNS(htmlNamespace, "mark")
    : doc.createElement("mark");
  mark.setAttribute("class", className);
  mark.setAttribute(
    "style",
    active
      ? "background-color:#fb923c;color:inherit;border-radius:2px"
      : "background-color:#fde047;color:inherit;border-radius:2px",
  );
  mark.textContent = text;
  return mark;
}

/**
 * 高亮当前幻灯片 SVG 中的搜索命中文本：
 * SVG `<text>`/`<tspan>` 内用高亮描边 tspan，foreignObject 的 XHTML 内容用 `<mark>`。
 * 解析失败时原样返回，不影响预览。
 */
export function highlightSlideSvg(
  svg: string,
  query: string,
  options?: SearchMatchOptions,
  activeOccurrence = -1,
): string {
  if (!query.trim()) return svg;
  try {
    // 真实 pptx-viewer 输出含 &nbsp; 等 HTML 实体与 XHTML foreignObject，
    // 严格 XML 解析会失败；改用 HTML 解析器保留 SVG/HTML 命名空间后再序列化。
    const parsed = new DOMParser().parseFromString(
      `<div id="pptx-search-root">${svg}</div>`,
      "text/html",
    );
    const svgEl = parsed.getElementById("pptx-search-root")?.querySelector("svg");
    if (!svgEl) return svg;
    const walker = parsed.createTreeWalker(svgEl, NodeFilter.SHOW_TEXT);
    const targets: Text[] = [];
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      const tag = textNode.parentElement?.localName.toLowerCase();
      if (
        tag !== "style" &&
        tag !== "script" &&
        tag !== "title" &&
        tag !== "desc" &&
        findMatchRanges(textNode.data, query, options).length > 0
      ) {
        targets.push(textNode);
      }
      current = walker.nextNode();
    }
    let occurrence = 0;
    for (const node of targets) {
      const ranges = findMatchRanges(node.data, query, options);
      if (ranges.length === 0) continue;
      const owner = node.ownerDocument;
      if (!owner) continue;
      const svgNamespace = findSvgTextNamespace(node);
      const parentNamespace = node.parentElement?.namespaceURI ?? "";
      const htmlNamespace = parentNamespace.endsWith("/1999/xhtml")
        ? parentNamespace
        : null;
      const fragment = owner.createDocumentFragment();
      let cursor = 0;
      for (const range of ranges) {
        if (range.start > cursor) {
          fragment.appendChild(owner.createTextNode(node.data.slice(cursor, range.start)));
        }
        fragment.appendChild(
          createSlideHighlightNode(
            owner,
            node.data.slice(range.start, range.end),
            svgNamespace,
            htmlNamespace,
            occurrence === activeOccurrence,
          ),
        );
        occurrence += 1;
        cursor = range.end;
      }
      if (cursor < node.data.length) {
        fragment.appendChild(owner.createTextNode(node.data.slice(cursor)));
      }
      node.parentNode?.replaceChild(fragment, node);
    }
    return svgEl.outerHTML;
  } catch {
    // @ignore-catch — 高亮失败回退原 SVG，不影响预览
    return svg;
  }
}
