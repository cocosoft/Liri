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

/** 文件内搜索匹配选项（代码预览搜索面板使用） */
export interface SearchMatchOptions {
  /** 区分大小写（默认不区分） */
  caseSensitive?: boolean;
  /** 全词匹配（两侧不得紧邻字母/数字/下划线） */
  wholeWord?: boolean;
  /** 按正则表达式匹配（忽略非法正则，返回空结果） */
  regex?: boolean;
}

export interface SearchMatchRange {
  start: number;
  end: number;
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function isWordChar(ch: string | undefined): boolean {
  return !!ch && WORD_CHAR_RE.test(ch);
}

function passesWholeWord(
  text: string,
  start: number,
  end: number,
  wholeWord: boolean | undefined,
): boolean {
  if (!wholeWord) return true;
  if (start > 0 && isWordChar(text[start - 1])) return false;
  if (end < text.length && isWordChar(text[end])) return false;
  return true;
}

/** 判断当前搜索模式下的查询是否可执行（仅非法正则返回 false） */
export function hasValidSearchPattern(
  rawQuery: string,
  options?: SearchMatchOptions,
): boolean {
  const query = rawQuery.trim();
  if (!options?.regex || !query) return true;
  try {
    new RegExp(query, options.caseSensitive ? "g" : "gi");
    return true;
  } catch {
    // @ignore-catch — 非法正则仅用于提示用户，不算异常
    return false;
  }
}

/** 在 text 中查找 query 的非重叠匹配区间，支持大小写/全词/正则选项 */
export function findMatchRanges(
  text: string,
  rawQuery: string,
  options?: SearchMatchOptions,
): SearchMatchRange[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const ranges: SearchMatchRange[] = [];
  if (options?.regex) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(query, options.caseSensitive ? "g" : "gi");
    } catch {
      // @ignore-catch — 非法正则按无命中处理
      return [];
    }
    let match = pattern.exec(text);
    while (match !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
      } else if (passesWholeWord(text, start, end, options.wholeWord)) {
        ranges.push({ start, end });
      }
      match = pattern.exec(text);
    }
    return ranges;
  }
  const haystack = options?.caseSensitive ? text : text.toLowerCase();
  const needle = options?.caseSensitive ? query : query.toLowerCase();
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    const end = idx + needle.length;
    if (passesWholeWord(text, idx, end, options?.wholeWord)) {
      ranges.push({ start: idx, end });
    }
    from = end;
  }
  return ranges;
}

/** 在 text 中查找 query 的非重叠匹配起始偏移（默认大小写不敏感，query 去除首尾空白） */
export function findMatchOffsets(
  text: string,
  rawQuery: string,
  options?: SearchMatchOptions,
): number[] {
  return findMatchRanges(text, rawQuery, options).map((range) => range.start);
}

/** 按页文本聚合命中：page 从 1 开始，occurrence 为该页内序号 */
export function collectPdfSearchHits(
  pageTexts: readonly string[],
  rawQuery: string,
  options?: SearchMatchOptions,
): PdfSearchHit[] {
  if (!rawQuery.trim()) return [];
  const hits: PdfSearchHit[] = [];
  pageTexts.forEach((text, index) => {
    findMatchOffsets(text, rawQuery, options).forEach((_offset, occurrence) => {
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
  options?: SearchMatchOptions,
): void {
  clearSearchHighlights(container);
  const query = rawQuery.trim();
  if (!query) return;
  const ranges = findMatchRanges(container.textContent ?? "", query, options);
  if (ranges.length === 0) return;
  // 倒序包裹：后面的文本切分不影响前面命中的偏移
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i]!;
    wrapTextRange(container, range.start, range.end, i === activeOccurrence);
  }
}
