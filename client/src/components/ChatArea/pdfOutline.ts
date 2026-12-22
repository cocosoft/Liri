/**
 * PDF 书签/大纲辅助（PdfPreview 侧边大纲使用）
 *
 * - `flattenPdfOutline`：把 pdfjs `getOutline()` 的树结构拍平为带层级的列表项；
 * - `resolvePdfOutlineDestPage`：把书签目标（命名目标 / 显式目标数组）解析为 1-based 页码。
 */
export interface PdfOutlineNode {
  title: string;
  dest: string | unknown[] | null;
  items?: readonly PdfOutlineNode[];
}

export interface PdfOutlineItem {
  id: string;
  title: string;
  depth: number;
  dest: string | unknown[] | null;
}

/** 深度优先拍平大纲树，生成稳定顺序 id；空标题忽略 */
export function flattenPdfOutline(
  nodes: readonly PdfOutlineNode[],
): PdfOutlineItem[] {
  const items: PdfOutlineItem[] = [];
  const visit = (list: readonly PdfOutlineNode[], depth: number) => {
    for (const node of list) {
      const title = (node.title ?? "").trim();
      if (title) {
        items.push({
          id: `pdf-outline-${items.length + 1}`,
          title,
          depth,
          dest: node.dest ?? null,
        });
      }
      if (node.items && node.items.length > 0) {
        visit(node.items, depth + 1);
      }
    }
  };
  visit(nodes, 0);
  return items;
}

/**
 * 根据当前页选出激活的大纲项：取已解析页码中 page <= currentPage 的最大页码项；
 * 同页并列保留靠前的项；无匹配返回 null。
 */
export function pickActivePdfOutlineId(
  items: readonly Pick<PdfOutlineItem, "id">[],
  pageById: Readonly<Record<string, number>>,
  currentPage: number,
): string | null {
  let active: string | null = null;
  let activePage = 0;
  for (const item of items) {
    const page = pageById[item.id];
    if (page === undefined) continue;
    if (page <= currentPage && page > activePage) {
      active = item.id;
      activePage = page;
    }
  }
  return active;
}

export interface PdfDestResolver {
  getDestination(id: string): Promise<unknown>;
  getPageIndex(ref: { num: number; gen: number }): Promise<number>;
}

/**
 * 解析书签目标对应的 1-based 页码；无法解析返回 null。
 * 目标可能是命名目标（字符串）或显式目标数组，首元素为页码索引或页面引用。
 */
export async function resolvePdfOutlineDestPage(
  doc: PdfDestResolver,
  dest: unknown,
): Promise<number | null> {
  if (dest === null || dest === undefined) return null;
  let explicit: unknown = dest;
  if (typeof dest === "string") {
    explicit = await doc.getDestination(dest);
  }
  if (!Array.isArray(explicit) || explicit.length === 0) return null;
  const target: unknown = explicit[0];
  if (typeof target === "number") {
    return Number.isFinite(target) ? target + 1 : null;
  }
  if (
    target !== null &&
    typeof target === "object" &&
    "num" in target &&
    "gen" in target
  ) {
    const pageIndex = await doc.getPageIndex(target as { num: number; gen: number });
    return pageIndex + 1;
  }
  return null;
}
