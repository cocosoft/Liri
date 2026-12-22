/**
 * PDF 文本搜索辅助（PdfPreview 使用）
 *
 * - `findMatchOffsets` / `collectPdfSearchHits`：大小写不敏感、非重叠匹配；
 *   前者给单页文本偏移，后者把每页文本聚合成带页码与页内序号的命中列表；
 * - `applySearchHighlights`：在 pdfjs TextLayer 容器里把命中文本包裹为 `<mark>`
 *   （跨 span 的命中按片段分别包裹），当前命中加 active 类；清空时 unwrap 还原。
 */

export interface PdfSearchHit {
  page: number;
  /** 该命中在本页内的序号（从 0 开始） */
  occurrence: number;
}

const MARK_CLASS = "pdf-search-mark";
const ACTIVE_CLASS = "pdf-search-mark-active";

/** 在 text 中查找 query 的非重叠匹配起始偏移（两侧大小写不敏感，query 去除首尾空白） */
export function findMatchOffsets(text: string, rawQuery: string): number[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const haystack = text.toLowerCase();
  const offsets: number[] = [];
  let from = 0;
  while (from <= haystack.length - query.length) {
    const idx = haystack.indexOf(query, from);
    if (idx === -1) break;
    offsets.push(idx);
    from = idx + query.length;
  }
  return offsets;
}

/** 按页文本聚合命中：page 从 1 开始，occurrence 为该页内序号 */
export function collectPdfSearchHits(
  pageTexts: readonly string[],
  rawQuery: string,
): PdfSearchHit[] {
  if (!rawQuery.trim()) return [];
  const hits: PdfSearchHit[] = [];
  pageTexts.forEach((text, index) => {
    findMatchOffsets(text, rawQuery).forEach((_offset, occurrence) => {
      hits.push({ page: index + 1, occurrence });
    });
  });
  return hits;
}

/** 移除容器内所有搜索 mark 并合并被切分的文本节点 */
export function clearSearchHighlights(container: HTMLElement): void {
  const marks = container.querySelectorAll(`mark.${MARK_CLASS}`);
  if (marks.length === 0) return;
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  });
  container.normalize();
}

function textNodesOf(root: HTMLElement): Text[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    nodes.push(current as Text);
    current = walker.nextNode();
  }
  return nodes;
}

/** 把容器整体文本中 [start, end) 区间按文本节点片段包裹为 mark */
function wrapTextRange(
  container: HTMLElement,
  start: number,
  end: number,
  active: boolean,
): void {
  const doc = container.ownerDocument;
  const nodes = textNodesOf(container);
  let cursor = 0;
  for (const textNode of nodes) {
    const nodeStart = cursor;
    const nodeEnd = cursor + textNode.data.length;
    cursor = nodeEnd;
    if (nodeEnd <= start || nodeStart >= end) continue;
    const from = Math.max(0, start - nodeStart);
    const to = Math.min(textNode.data.length, end - nodeStart);
    if (to <= from) continue;
    let target = textNode;
    if (from > 0) target = target.splitText(from);
    if (to - from < target.data.length) target.splitText(to - from);
    const mark = doc.createElement("mark");
    mark.className = active ? `${MARK_CLASS} ${ACTIVE_CLASS}` : MARK_CLASS;
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
  }
}

/**
 * 在文本层容器上应用搜索高亮。
 * activeOccurrence 为 -1 表示不高亮当前项（全部按普通命中处理）。
 */
export function applySearchHighlights(
  container: HTMLElement,
  rawQuery: string,
  activeOccurrence = -1,
): void {
  clearSearchHighlights(container);
  const query = rawQuery.trim();
  if (!query) return;
  const offsets = findMatchOffsets(container.textContent ?? "", query);
  if (offsets.length === 0) return;
  // 倒序包裹：后面的文本切分不影响前面命中的偏移
  for (let i = offsets.length - 1; i >= 0; i--) {
    const start = offsets[i]!;
    wrapTextRange(container, start, start + query.length, i === activeOccurrence);
  }
}
