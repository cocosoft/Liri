/**
 * DOCX 客户端分页：把 mammoth 生成的连续 HTML 按 A4 纸张高度切分为多页。
 *
 * 做法：
 * - 用与预览完全一致的 `.office-docx-body` 样式在离屏容器中按页宽测量每个顶层块；
 * - 普通块按累计高度分页；超过整页高度的表格按行切分，并在续页重复表头；
 * - 最终每页输出一段独立 HTML，由 DocxRenderer 渲染为独立纸张。
 */

import {
  DOCX_PAGE_BREAK_CLASS,
  DOCX_SECTION_BREAK_CLASS,
} from "./docxChrome";

/** A4 纸张在 96dpi 下的像素尺寸（与 DSH / Word 页面比例一致） */
export const DOCX_PAGE_WIDTH = 794;
export const DOCX_PAGE_HEIGHT = 1123;
export const DOCX_PAGE_PADDING_X = 56;
export const DOCX_PAGE_PADDING_Y = 56;
export const DOCX_PAGE_CONTENT_WIDTH = DOCX_PAGE_WIDTH - DOCX_PAGE_PADDING_X * 2;
export const DOCX_PAGE_CONTENT_HEIGHT = DOCX_PAGE_HEIGHT - DOCX_PAGE_PADDING_Y * 2;

export interface DocxFlowBlock {
  html: string;
  height: number;
  /** 相对上一块底部的外部距离（仅当本块不是页首元素时生效） */
  gapBefore: number;
}

export interface DocxFlowTable {
  kind: "table";
  /** 仅含表格属性的空表壳（`<table ...></table>`），用于生成每页片段 */
  shellHtml: string;
  headerHtml: string | null;
  headerHeight: number;
  rows: Array<{ html: string; height: number }>;
  /** 未超页时直接使用的整表 HTML 与高度 */
  fullHtml: string;
  fullHeight: number;
  gapBefore: number;
}

export type DocxFlowItem =
  | ({ kind: "block" } & DocxFlowBlock)
  | DocxFlowTable
  | { kind: "pageBreak" }
  | {
      kind: "sectionBreak";
      sectionIndex: number;
      /** 分节符类型：oddPage/evenPage 需按物理页奇偶补空白页 */
      breakType?: "oddPage" | "evenPage";
    };

export interface DocxPaginationResult {
  pages: string[];
  /** 每页起始内容所属节索引（与 pages 等长） */
  pageSections: number[];
}

function buildTableFragment(
  shellHtml: string,
  headerHtml: string | null,
  rowHtmls: string[],
): string {
  const inner: string[] = [];
  if (headerHtml) inner.push(`<thead>${headerHtml}</thead>`);
  inner.push(`<tbody>${rowHtmls.join("")}</tbody>`);
  return shellHtml.replace(/<\/table>\s*$/i, `${inner.join("")}</table>`);
}

function isLikelyHeaderRow(row: HTMLTableRowElement): boolean {
  const cells = Array.from(row.cells);
  if (cells.length === 0) return false;
  if (cells.some((cell) => cell.tagName === "TH")) return true;
  return cells.every((cell) => cell.querySelector("strong, b") !== null);
}

export interface DocxPaginationSection {
  pageNumberStart?: number;
}

/** 将测得的块/表格流按页高打包为多页 HTML，并记录每页所属节 */
export function packDocxDocument(
  items: readonly DocxFlowItem[],
  contentHeight: number,
  sectionNumbering?: readonly DocxPaginationSection[],
): DocxPaginationResult {
  const pages: string[] = [];
  const pageSections: number[] = [];
  let current: string[] = [];
  let used = 0;
  let currentSection = 0;
  let pendingSection: number | null = null;
  const hasNumbering =
    Array.isArray(sectionNumbering) && sectionNumbering.length > 0;
  const startOf = (sectionIndex: number): number | undefined => {
    const raw = sectionNumbering?.[sectionIndex]?.pageNumberStart;
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 0
      ? raw
      : undefined;
  };
  let nextLogical = hasNumbering ? (startOf(0) ?? 1) : 1;

  const enterSection = (sectionIndex: number) => {
    currentSection = sectionIndex;
    if (!hasNumbering) return;
    const start = startOf(sectionIndex);
    if (start !== undefined) nextLogical = start;
  };
  const pushPage = (html: string, sectionIndex: number) => {
    pages.push(html);
    pageSections.push(sectionIndex);
    if (hasNumbering) nextLogical += 1;
  };
  const flush = () => {
    if (current.length > 0) {
      pushPage(current.join(""), currentSection);
      current = [];
      used = 0;
    }
    if (pendingSection !== null) {
      const next = pendingSection;
      pendingSection = null;
      enterSection(next);
    }
  };
  const append = (html: string, height: number, gapBefore: number) => {
    const gap = current.length > 0 ? gapBefore : 0;
    if (current.length > 0 && used + gap + height > contentHeight) {
      flush();
    }
    const actualGap = current.length > 0 ? gapBefore : 0;
    current.push(html);
    used += actualGap + height;
  };

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.kind === "pageBreak") {
      if (current.length > 0) {
        flush();
      } else {
        // 连续手动分页符（或文首分页符）在 Word 中会产生空白页，保留该页
        pushPage("", currentSection);
        if (pendingSection !== null) {
          const next = pendingSection;
          pendingSection = null;
          enterSection(next);
        }
      }
      continue;
    }
    if (item.kind === "sectionBreak") {
      if (item.breakType === "oddPage" || item.breakType === "evenPage") {
        if (current.length > 0) flush();
        const wantOdd = item.breakType === "oddPage";
        // 有节页码元数据时按逻辑页码判定奇偶（含分节重启页码），否则退回物理页
        const candidateLogical = hasNumbering
          ? (startOf(item.sectionIndex) ?? nextLogical)
          : pages.length + 1;
        const candidateOdd = candidateLogical % 2 === 1;
        if (candidateOdd !== wantOdd) {
          // 奇偶页分节：补一张空白页，使下一节从指定奇偶页开始
          pushPage("", currentSection);
        }
      }
      if (current.length > 0) {
        // 连续分节（未强制换页）：当前页仍属旧节，下一页起归属新节
        pendingSection = item.sectionIndex;
      } else {
        pendingSection = null;
        enterSection(item.sectionIndex);
      }
      continue;
    }
    if (item.kind === "block") {
      // 标题与紧随其后的内容保持同页，避免页尾孤立标题
      if (current.length > 0 && /^<h[1-6][\s>]/i.test(item.html)) {
        const next = items[index + 1];
        if (
          next &&
          next.kind !== "pageBreak" &&
          next.kind !== "sectionBreak"
        ) {
          const nextFirstHeight =
            next.kind === "block"
              ? next.height
              : next.fullHeight <= contentHeight
                ? next.fullHeight
                : (next.headerHtml ? next.headerHeight : 0) +
                  (next.rows[0]?.height ?? 0);
          const combined = item.height + next.gapBefore + nextFirstHeight;
          if (
            combined <= contentHeight &&
            used + item.gapBefore + combined > contentHeight
          ) {
            flush();
          }
        }
      }
      append(item.html, item.height, item.gapBefore);
      continue;
    }

    // 能整页放下的表格优先整体保留
    if (item.fullHeight <= contentHeight) {
      append(item.fullHtml, item.fullHeight, item.gapBefore);
      continue;
    }

    const rows = item.rows;
    let rowIndex = 0;
    let firstFragment = true;
    while (rowIndex < rows.length) {
      const gap = current.length > 0 ? item.gapBefore : 0;
      const headerHeight = item.headerHtml ? item.headerHeight : 0;
      const available = contentHeight - used - gap - headerHeight;
      if (available <= 0 && current.length > 0) {
        flush();
        continue;
      }
      const fragmentRows: string[] = [];
      let fragmentHeight = 0;
      while (rowIndex < rows.length) {
        const row = rows[rowIndex]!;
        if (fragmentRows.length > 0 && fragmentHeight + row.height > available) {
          break;
        }
        // 单行本身超过可用空间时也至少放一行，避免死循环
        fragmentRows.push(row.html);
        fragmentHeight += row.height;
        rowIndex += 1;
        if (fragmentHeight >= available) break;
      }
      const html = buildTableFragment(
        item.shellHtml,
        item.headerHtml,
        fragmentRows,
      );
      append(
        html,
        headerHeight + fragmentHeight,
        firstFragment ? item.gapBefore : 0,
      );
      firstFragment = false;
    }
  }
  flush();
  if (pages.length === 0) {
    return { pages: [""], pageSections: [currentSection] };
  }
  return { pages, pageSections };
}

/** 将测得的块/表格流按页高打包为多页 HTML */
export function packDocxFlow(
  items: readonly DocxFlowItem[],
  contentHeight: number,
): string[] {
  return packDocxDocument(items, contentHeight).pages;
}

async function waitForImages(container: HTMLElement): Promise<void> {
  const pending = Array.from(container.querySelectorAll("img")).filter(
    (img) => !img.complete && typeof img.decode === "function",
  );
  if (pending.length === 0) return;
  await Promise.all(
    pending.map(async (img) => {
      try {
        await img.decode();
      } catch {
        // @ignore-catch — 单张图片解码失败不影响其余内容分页
      }
    }),
  );
}

/**
 * 将已清洗的 DOCX HTML 按页高切分为多页 HTML。
 * 无法在无布局环境（如 jsdom）中测量时自然退化为单页。
 */
export async function paginateDocxHtml(
  html: string,
  options?: {
    contentWidth?: number;
    contentHeight?: number;
    sections?: readonly DocxPaginationSection[];
  },
): Promise<DocxPaginationResult> {
  const contentWidth = options?.contentWidth ?? DOCX_PAGE_CONTENT_WIDTH;
  const contentHeight = options?.contentHeight ?? DOCX_PAGE_CONTENT_HEIGHT;
  if (typeof document === "undefined") {
    return { pages: [html], pageSections: [0] };
  }

  const measure = document.createElement("div");
  measure.className = "office-docx-body";
  measure.style.cssText = `position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;width:${contentWidth}px;`;
  measure.innerHTML = html;
  document.body.appendChild(measure);
  try {
    // 仅在确有图片需要解码时才让出事件循环；纯文本/已加载图片保持同步测量，避免临时节点被外部观察到
    const pendingImages = Array.from(measure.querySelectorAll("img")).some(
      (img) => !img.complete && typeof img.decode === "function",
    );
    if (pendingImages) await waitForImages(measure);
    const containerRect = measure.getBoundingClientRect();
    const topOffset = containerRect.top;

    const items: DocxFlowItem[] = [];
    let previousBottom: number | null = null;
    for (const child of Array.from(measure.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.classList.contains(DOCX_PAGE_BREAK_CLASS)) {
        items.push({ kind: "pageBreak" });
        previousBottom = null;
        continue;
      }
      if (child.classList.contains(DOCX_SECTION_BREAK_CLASS)) {
        const sectionIndex = Number(child.getAttribute("data-section-index"));
        const breakType = child.getAttribute("data-section-break-type");
        items.push({
          kind: "sectionBreak",
          sectionIndex:
            Number.isInteger(sectionIndex) && sectionIndex >= 0
              ? sectionIndex
              : 0,
          ...(breakType === "oddPage" || breakType === "evenPage"
            ? { breakType }
            : {}),
        });
        previousBottom = null;
        continue;
      }
      const rect = child.getBoundingClientRect();
      if (
        rect.height === 0 &&
        !child.matches("img,table,svg") &&
        !child.querySelector("img,table,svg") &&
        (child.textContent ?? "").trim() === ""
      ) {
        // 空段落（如分页符拆分产生的空 <p>）不占版面，也不应让分节标记误判当前页已有内容
        continue;
      }
      const top = rect.top - topOffset;
      const bottom = rect.bottom - topOffset;
      const gapBefore =
        previousBottom === null ? 0 : Math.max(0, top - previousBottom);
      previousBottom = Math.max(previousBottom ?? bottom, bottom);

      if (child.tagName === "TABLE") {
        const table = child as HTMLTableElement;
        const allRows = Array.from(table.rows);
        if (rect.height > contentHeight && allRows.length > 1) {
          const firstIsHeader = isLikelyHeaderRow(allRows[0]!);
          const headerRow = firstIsHeader ? allRows[0]! : null;
          const bodyRows = firstIsHeader ? allRows.slice(1) : allRows;
          const shell = table.cloneNode(false) as HTMLTableElement;
          // 保留列宽定义：分页切片时 colgroup 必须在每个续页片段中重复
          const colgroup = table.querySelector(":scope > colgroup");
          if (colgroup) shell.appendChild(colgroup.cloneNode(true));
          items.push({
            kind: "table",
            shellHtml: shell.outerHTML,
            headerHtml: headerRow?.outerHTML ?? null,
            headerHeight: headerRow
              ? headerRow.getBoundingClientRect().height
              : 0,
            rows: bodyRows.map((row) => ({
              html: row.outerHTML,
              height: row.getBoundingClientRect().height,
            })),
            fullHtml: table.outerHTML,
            fullHeight: rect.height,
            gapBefore,
          });
          continue;
        }
      }
      items.push({
        kind: "block",
        html: child.outerHTML,
        height: rect.height,
        gapBefore,
      });
    }
    return packDocxDocument(items, contentHeight, options?.sections);
  } finally {
    measure.remove();
  }
}
