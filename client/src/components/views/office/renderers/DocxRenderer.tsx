/**
 * DocxRenderer — .docx 懒加载渲染器
 * mammoth 将 .docx 转为 HTML，DOMPurify 清洗后以「纸张」容器排版渲染：
 * - A4 视觉纸张（白底 + 阴影 + 灰底背景），保留原始文档颜色（不再整页反色）
 * - 标题 1–6 / 引用 / 列表 / 表格 / 图片自适应样式由 .office-docx-body 统一提供
 * - 标题达到 2 个及以上时展示文档大纲侧栏，点击跳转到对应标题
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import mammoth from "mammoth";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { sanitizeDocHtml } from "./purifyConfig";
import {
  loadOfficeFileBytes,
  type OfficeRendererSource,
} from "./officeRendererSource";
import { handleClientError } from "../../../../utils/handleError";
import { formatCommentTime } from "../../../../utils/format";
import {
  buildDocxOutline,
  pickActiveDocxHeading,
  type DocxHeading,
} from "../docxOutline";
import {
  applySearchHighlights,
  findMatchOffsets,
  hasValidSearchPattern,
} from "../../../ChatArea/pdfSearch";
import SearchOptionToggles, {
  DEFAULT_SEARCH_MATCH_OPTIONS,
  type SearchMatchOptionsState,
} from "../../../ChatArea/SearchOptionToggles";
import { usePreviewFindShortcut } from "../../../../hooks/usePreviewFindShortcut";
import { highlightOfficeFocusElement } from "../officeFocusHighlight";
import { paginateDocxHtml } from "../docxPagination";
import { applyDocxBodyStyles } from "../docxBodyStyle";
import { applyDocxBodyTables } from "../docxTableStyle";
import { applyDocxBodyImages } from "../docxImageStyle";
import {
  collectDocxStyleRefsByPage,
  EMPTY_DOCX_CHROME,
  fillDocxPageTokens,
  normalizeDocxPageBreaks,
  normalizeDocxSectionBreaks,
  prepareDocxPreview,
  type DocxPageChrome,
  type DocxSectionChrome,
} from "../docxChrome";
import {
  extractDocxComments,
  type DocxComment,
} from "../../../../utils/docxComments";
import {
  contextRefFromFile,
  OFFICE_CONTEXT_MAX_REFS,
} from "../officeContext";
import { fillOfficeChatInput } from "../officeChatInput";
import { applyInlineOfficeEdit } from "../officeInlineEdit";

interface DocxRendererProps {
  file: FileInfo;
  /** 自定义二进制来源（聊天文件面板按绝对路径读取）；提供后不读写办公预览缓存 */
  source?: OfficeRendererSource;
  /** 缩放百分比（100 = 原始纸张大小；办公模块工具栏传入） */
  zoom?: number;
}

/** 预览缓存载荷版本（页眉页脚样式继承/空白页/批注缓存后旧缓存需回源重解析） */
const DOCX_PREVIEW_CACHE_VERSION = 26;

/** 标题/引用样式映射（Word 样式名 → 语义 HTML） */
const DOCX_STYLE_MAP = [
  "p[style-name='Heading 1'] => h1:fresh",
  "p[style-name='Heading 2'] => h2:fresh",
  "p[style-name='Heading 3'] => h3:fresh",
  "p[style-name='Heading 4'] => h4:fresh",
  "p[style-name='Heading 5'] => h5:fresh",
  "p[style-name='Heading 6'] => h6:fresh",
  "p[style-name='Quote'] => blockquote:fresh",
  "p[style-name='Intense Quote'] => blockquote:fresh",
  "br[type='page'] => hr.docx-page-break",
];

function parseSectionChrome(raw: unknown): DocxSectionChrome | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = raw as Partial<DocxSectionChrome>;
  if (
    typeof parsed.pageWidth !== "number" ||
    typeof parsed.pageHeight !== "number" ||
    typeof parsed.marginTop !== "number" ||
    typeof parsed.marginBottom !== "number" ||
    typeof parsed.marginLeft !== "number" ||
    typeof parsed.marginRight !== "number"
  ) {
    return null;
  }
  const strOrNull = (v: unknown) => (typeof v === "string" ? v : null);
  const numOr = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;
  const start = parsed.pageNumberStart;
  const format = parsed.pageNumberFormat;
  const validFormat =
    format === "decimal" ||
    format === "decimalZero" ||
    format === "lowerRoman" ||
    format === "upperRoman" ||
    format === "lowerLetter" ||
    format === "upperLetter" ||
    format === "chineseCounting" ||
    format === "chineseCountingThousand" ||
    format === "numberInDash" ||
    format === "decimalEnclosedCircle";
  return {
    headerHtml: strOrNull(parsed.headerHtml),
    footerHtml: strOrNull(parsed.footerHtml),
    firstHeaderHtml: strOrNull(parsed.firstHeaderHtml),
    firstFooterHtml: strOrNull(parsed.firstFooterHtml),
    evenHeaderHtml: strOrNull(parsed.evenHeaderHtml),
    evenFooterHtml: strOrNull(parsed.evenFooterHtml),
    titlePage: parsed.titlePage === true,
    evenAndOddHeaders: parsed.evenAndOddHeaders === true,
    pageWidth: parsed.pageWidth,
    pageHeight: parsed.pageHeight,
    marginTop: parsed.marginTop,
    marginBottom: parsed.marginBottom,
    marginLeft: parsed.marginLeft,
    marginRight: parsed.marginRight,
    headerDistance: numOr(
      parsed.headerDistance,
      EMPTY_DOCX_CHROME.headerDistance,
    ),
    footerDistance: numOr(
      parsed.footerDistance,
      EMPTY_DOCX_CHROME.footerDistance,
    ),
    ...(typeof start === "number" && Number.isInteger(start) && start >= 0
      ? { pageNumberStart: start }
      : {}),
    ...(validFormat ? { pageNumberFormat: format } : {}),
  };
}

function parseCachedChrome(raw: string | undefined): DocxPageChrome | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      sections?: unknown;
      cacheVersion?: unknown;
    };
    if (!parsed || typeof parsed !== "object") return null;
    // 旧版缓存缺少样式继承/空白页修复，或缺少分节信息时回源重新解析
    if (
      parsed.cacheVersion !== DOCX_PREVIEW_CACHE_VERSION ||
      !Array.isArray(parsed.sections) ||
      parsed.sections.length === 0
    ) {
      return null;
    }
    const sections: DocxSectionChrome[] = [];
    for (const item of parsed.sections) {
      const section = parseSectionChrome(item);
      if (!section) return null;
      sections.push(section);
    }
    const last = sections[sections.length - 1]!;
    return { ...last, sections };
  } catch {
    // @ignore-catch — 缓存中的页眉页脚数据损坏时退回重新解析
    return null;
  }
}

function parseCachedDocxComments(raw: string | undefined): DocxComment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { comments?: unknown };
    const rawComments = parsed?.comments;
    if (!Array.isArray(rawComments)) return [];
    return rawComments.filter(
      (item): item is DocxComment =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        typeof (item as { text?: unknown }).text === "string",
    );
  } catch {
    // @ignore-catch — 缓存批注损坏时忽略批注数据
    return [];
  }
}

interface RenderedDocxPageMeta {
  section: DocxSectionChrome;
  sectionIndex: number;
  pageNumber: number;
  sectionPageCount: number;
  isFirstOfSection: boolean;
}

function resolveDocxPageMeta(
  pages: string[],
  pageSections: number[] | null,
  chrome: DocxPageChrome,
): RenderedDocxPageMeta[] {
  const sections =
    chrome.sections && chrome.sections.length > 0 ? chrome.sections : [chrome];
  let currentSectionIdx = 0;
  let currentNumber = 0;
  const resolved: Array<Omit<RenderedDocxPageMeta, "sectionPageCount">> =
    pages.map((_, index) => {
      const rawIdx = pageSections?.[index];
      let sectionIdx =
        typeof rawIdx === "number" &&
        Number.isInteger(rawIdx) &&
        rawIdx >= 0 &&
        rawIdx < sections.length
          ? rawIdx
          : currentSectionIdx;
      if (sectionIdx < currentSectionIdx) sectionIdx = currentSectionIdx;
      const section = sections[sectionIdx]!;
      const isFirstOfSection =
        index === 0 || sectionIdx !== currentSectionIdx;
      if (isFirstOfSection) {
        currentNumber =
          section.pageNumberStart ?? (index === 0 ? 1 : currentNumber + 1);
        currentSectionIdx = sectionIdx;
      } else {
        currentNumber += 1;
      }
      return {
        section,
        sectionIndex: sectionIdx,
        pageNumber: currentNumber,
        isFirstOfSection,
      };
    });
  const sectionCounts = new Map<number, number>();
  for (const meta of resolved) {
    sectionCounts.set(
      meta.sectionIndex,
      (sectionCounts.get(meta.sectionIndex) ?? 0) + 1,
    );
  }
  return resolved.map((meta) => ({
    ...meta,
    sectionPageCount: sectionCounts.get(meta.sectionIndex) ?? 1,
  }));
}

const DOCX_QUOTE_BLOCK_SELECTOR =
  ".office-docx-body p, .office-docx-body h1, .office-docx-body h2, .office-docx-body h3, .office-docx-body h4, .office-docx-body h5, .office-docx-body h6, .office-docx-body li, .office-docx-body td, .office-docx-body blockquote";

export function DocxRenderer({ file, source, zoom = 100 }: DocxRendererProps) {
  const { t } = useTranslation();
  const {
    previewCache,
    addToCache,
    setPreviewState,
    selectedFile,
    composerRefs,
    addComposerContextRef,
    pendingFocusAnchor,
    clearPendingFocusAnchor,
  } = useOfficeStore();
  const [html, setHtml] = useState<string | null>(null);
  const [pages, setPages] = useState<string[] | null>(null);
  const [pageSections, setPageSections] = useState<number[] | null>(null);
  const [chrome, setChrome] = useState<DocxPageChrome>(EMPTY_DOCX_CHROME);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [headings, setHeadings] = useState<DocxHeading[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [comments, setComments] = useState<DocxComment[]>([]);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeOccurrence, setActiveOccurrence] = useState(-1);
  const [matchCount, setMatchCount] = useState(0);
  const [searchOptions, setSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [loading, setLoading] = useState(true);
  /** 正文选中文字后的「引用给 AI」浮层锚点 */
  const [selectionQuote, setSelectionQuote] = useState<{
    text: string;
    page?: number;
    paragraphIndex?: number;
    x: number;
    y: number;
  } | null>(null);
  /** 页内段落编辑（双击段落进入所见即所得输入层） */
  const [inlineEdit, setInlineEdit] = useState<{
    paragraphIndex: number;
    text: string;
    x: number;
    y: number;
    width: number;
    busy: boolean;
    error?: string;
  } | null>(null);
  const useOfficeCache = !source;
  const scrollRef = useRef<HTMLDivElement>(null);
  const hadContentRef = useRef(false);
  const pendingScrollTopRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  usePreviewFindShortcut(true, searchInputRef, openSearch);

  useEffect(() => {
    let cancelled = false;
    pendingScrollTopRef.current =
      hadContentRef.current && scrollRef.current
        ? scrollRef.current.scrollTop
        : null;
    setHtml(null);
    setPages(null);
    setPageSections(null);
    setChrome(EMPTY_DOCX_CHROME);
    setRenderError(null);
    setHeadings([]);
    setActiveHeadingId(null);
    setComments([]);
    setCommentsOpen(false);
    setSearchOpen(false);
    setSearchQuery("");
    setActiveOccurrence(-1);
    setMatchCount(0);
    setSelectionQuote(null);
    setLoading(true);
    if (useOfficeCache) setPreviewState("loading");

    async function load() {
      const cached = useOfficeCache ? previewCache[file.id] : undefined;
      const cachedChrome =
        cached && cached.mtime === file.mtime
          ? parseCachedChrome(cached.data)
          : null;
      if (cached && cached.mtime === file.mtime && cachedChrome) {
        if (cancelled) return;
        const outline = buildDocxOutline(cached.html);
        setHtml(outline.html);
        hadContentRef.current = true;
        setHeadings(outline.headings);
        setChrome(cachedChrome);
        setComments(parseCachedDocxComments(cached.data));
        setLoading(false);
        setPreviewState("success");
        return;
      }

      try {
        const arrayBuffer = await loadOfficeFileBytes(
          file,
          source,
          t("office.docxLoadFailed", "文档加载失败"),
        );
        if (cancelled) return;

        const prepared = prepareDocxPreview(arrayBuffer);
        const docxComments = extractDocxComments(arrayBuffer);
        setChrome(prepared.chrome);
        setComments(docxComments);
        const result = await mammoth.convertToHtml(
          { arrayBuffer: prepared.arrayBuffer },
          {
            styleMap: DOCX_STYLE_MAP,
            // 图片内联为 data URI，避免 blob URL 生命周期问题
            convertImage: mammoth.images.imgElement((image) =>
              image.read("base64").then((base64) => ({
                src: `data:${image.contentType};base64,${base64}`,
              })),
            ),
          },
        );
        if (cancelled) return;

        const sanitized = sanitizeDocHtml(result.value);
        const styled = applyDocxBodyStyles(
          sanitized,
          prepared.bodyParagraphs,
        );
        const withTables = applyDocxBodyTables(styled, prepared.bodyTables);
        const firstSection = prepared.chrome.sections[0] ?? prepared.chrome;
        const withImages = applyDocxBodyImages(
          withTables,
          prepared.bodyImages,
          {
            left: firstSection.marginLeft,
            top: firstSection.marginTop,
            right: firstSection.marginRight,
            bottom: firstSection.marginBottom,
          },
        );
        const normalized = normalizeDocxSectionBreaks(
          normalizeDocxPageBreaks(withImages),
        );
        const outline = buildDocxOutline(normalized);
        setHtml(outline.html);
        hadContentRef.current = true;
        setHeadings(outline.headings);
        if (useOfficeCache) {
          addToCache(
            file.id,
            outline.html,
            file.mtime,
            JSON.stringify({
              ...prepared.chrome,
              cacheVersion: DOCX_PREVIEW_CACHE_VERSION,
              comments: docxComments,
            }),
          );
          setPreviewState("success");
        }
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "views:office:DocxRenderer",
          action: "render",
        });
        const message =
          err instanceof Error
            ? err.message
            : t("office.docxLoadFailed", "文档加载失败");
        setRenderError(message);
        if (useOfficeCache) setPreviewState("error", message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.mtime, source]);

  /** 草稿原地刷新后恢复刷新前的滚动位置 */
  useEffect(() => {
    if (loading || !html) return;
    const pending = pendingScrollTopRef.current;
    if (pending === null) return;
    pendingScrollTopRef.current = null;
    const timer = window.setTimeout(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = pending;
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loading, html]);

  /** 正文 HTML 就绪后按 A4 页高切分为多页（测量失败退化为单页） */
  useEffect(() => {
    if (!html) {
      setPages(null);
      setPageSections(null);
      return;
    }
    let cancelled = false;
    setPages(null);
    setPageSections(null);
    const contentWidth = Math.max(
      120,
      chrome.pageWidth - chrome.marginLeft - chrome.marginRight,
    );
    const contentHeight = Math.max(
      120,
      chrome.pageHeight - chrome.marginTop - chrome.marginBottom,
    );
    void paginateDocxHtml(html, {
      contentWidth,
      contentHeight,
      sections: chrome.sections,
    })
      .then((result) => {
        if (cancelled) return;
        setPages(result.pages);
        setPageSections(result.pageSections);
      })
      .catch((err) => {
        if (cancelled) return;
        handleClientError(err, {
          module: "views:office:DocxRenderer",
          action: "paginate",
        });
        setPages([html]);
        setPageSections([0]);
      });
    return () => {
      cancelled = true;
    };
  }, [html, chrome]);

  /** 跟随滚动位置高亮当前所在标题 */
  useEffect(() => {
    if (!html || !pages || headings.length === 0) return;
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const box = el.getBoundingClientRect();
      const positions = headings.map((heading) => {
        const node = el.querySelector<HTMLElement>(`#${heading.id}`);
        const rect = node?.getBoundingClientRect();
        return {
          id: heading.id,
          top: rect ? rect.top - box.top : Number.POSITIVE_INFINITY,
        };
      });
      setActiveHeadingId(pickActiveDocxHeading(positions, 0));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [html, pages, headings]);

  /** 搜索：计算全文命中数量并重置当前命中项 */
  useEffect(() => {
    const body = bodyRef.current;
    const query = searchQuery.trim();
    if (!body || !query) {
      setMatchCount(0);
      setActiveOccurrence(-1);
      return;
    }
    const count = findMatchOffsets(
      body.textContent ?? "",
      query,
      searchOptions,
    ).length;
    setMatchCount(count);
    setActiveOccurrence(count > 0 ? 0 : -1);
  }, [html, pages, searchQuery, searchOptions]);

  /** 搜索：应用高亮并把当前命中滚动到视口居中 */
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    applySearchHighlights(body, searchQuery, activeOccurrence, searchOptions);
    if (searchQuery.trim() && activeOccurrence >= 0) {
      body
        .querySelector<HTMLElement>("mark.pdf-search-mark-active")
        ?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }
  }, [html, pages, searchQuery, activeOccurrence, searchOptions]);

  /** 消费 AI 回答定位 chip 写入的待跳转页码/段落（仅执行一次） */
  useEffect(() => {
    const pending = pendingFocusAnchor;
    if (
      !pending ||
      pending.fileId !== file.id ||
      pending.target.kind !== "docx"
    ) {
      return;
    }
    if (loading || !html) return;
    const root = bodyRef.current;
    if (!root) return;
    const target = pending.target;
    let element: HTMLElement | null = null;
    if (target.paragraphIndex !== undefined) {
      element =
        root.querySelectorAll<HTMLElement>(DOCX_QUOTE_BLOCK_SELECTOR)[
          target.paragraphIndex
        ] ?? null;
    } else if (target.page !== undefined) {
      element = root.querySelector<HTMLElement>(
        `[data-testid="docx-paper"][data-page="${target.page}"]`,
      );
    }
    element?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    highlightOfficeFocusElement(element);
    clearPendingFocusAnchor();
  }, [
    pendingFocusAnchor,
    file.id,
    loading,
    html,
    pages,
    clearPendingFocusAnchor,
  ]);

  const regexInvalid =
    searchQuery.trim() !== "" &&
    searchOptions.regex &&
    !hasValidSearchPattern(searchQuery, searchOptions);

  if (loading || (html && !pages)) {
    return (
      <div
        role="status"
        className="flex items-center justify-center h-full text-gray-400"
      >
        {t("common.loading", "加载中...")}
      </div>
    );
  }

  if (!html) {
    return (
      <div className="flex items-center justify-center h-full px-4 text-center text-gray-400">
        {renderError ?? t("office.docxRenderFailed", "无法渲染文档内容")}
      </div>
    );
  }

  const scrollToHeading = (id: string) => {
    setActiveHeadingId(id);
    const node = scrollRef.current?.querySelector<HTMLElement>(`#${id}`);
    node?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  /** 正文超链接：内链（脚注/书签）滚动到目标，外链新标签打开，避免整页跳离预览 */
  const handleDocxContentClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement | null)?.closest?.("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (!href) return;
    event.preventDefault();
    event.stopPropagation();
    if (href.startsWith("#")) {
      const id = decodeURIComponent(href.slice(1));
      if (!id) return;
      const target = document.getElementById(id);
      if (target && scrollRef.current?.contains(target)) {
        target.scrollIntoView({ block: "start", behavior: "smooth" });
      }
      return;
    }
    if (/^(?:https?:|mailto:|tel:)/i.test(href)) {
      window.open(href, "_blank", "noopener,noreferrer");
    }
  };

  const stepSearchMatch = (delta: number) => {
    if (matchCount === 0) return;
    setActiveOccurrence((prev) => {
      const base = prev < 0 ? (delta > 0 ? -1 : 0) : prev;
      return (((base + delta) % matchCount) + matchCount) % matchCount;
    });
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    setActiveOccurrence(-1);
    setMatchCount(0);
  };

  const searchNavButtonClass =
    "flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-40";

  const isOfficePreview = selectedFile?.id === file.id;

  /** 捕获正文选中文字，显示「引用给 AI」浮层并尝试定位段落序号 */
  const captureDocxSelection = () => {
    if (!isOfficePreview) return;
    const root = bodyRef.current;
    const selection = window.getSelection();
    if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) {
      setSelectionQuote(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const container = range.commonAncestorContainer;
    const element =
      container.nodeType === Node.ELEMENT_NODE
        ? (container as Element)
        : container.parentElement;
    if (!element || !root.contains(element)) {
      setSelectionQuote(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setSelectionQuote(null);
      return;
    }
    const anchorEl = element.closest(DOCX_QUOTE_BLOCK_SELECTOR);
    const blocks = Array.from(root.querySelectorAll(DOCX_QUOTE_BLOCK_SELECTOR));
    const paragraphIndex = anchorEl ? blocks.indexOf(anchorEl) : -1;
    const paperEl = element.closest<HTMLElement>('[data-testid="docx-paper"]');
    const page = paperEl?.dataset.page ? Number(paperEl.dataset.page) : undefined;
    const rect = range.getBoundingClientRect();
    setSelectionQuote({
      text,
      ...(page !== undefined && Number.isFinite(page) ? { page } : {}),
      ...(paragraphIndex >= 0 ? { paragraphIndex } : {}),
      x: Math.min(
        Math.max(8, rect.left + rect.width / 2 - 44),
        Math.max(8, window.innerWidth - 104),
      ),
      y: Math.min(
        Math.max(8, rect.bottom + 8),
        Math.max(8, window.innerHeight - 40),
      ),
    });
  };

  /** 双击段落：在该位置打开页内文本编辑层，提交后写入共享草稿并重渲染 */
  const handleDocxDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isOfficePreview || source) return;
    const root = bodyRef.current;
    if (!root) return;
    const target = event.target as HTMLElement | null;
    const block = target?.closest(DOCX_QUOTE_BLOCK_SELECTOR) as HTMLElement | null;
    if (!block || !root.contains(block)) return;
    if (block.tagName === "TD" || block.tagName === "TH") {
      setInlineEdit(null);
      return;
    }
    const blocks = Array.from(root.querySelectorAll(DOCX_QUOTE_BLOCK_SELECTOR));
    const paragraphIndex = blocks.indexOf(block);
    if (paragraphIndex < 0) return;
    const rect = block.getBoundingClientRect();
    setSelectionQuote(null);
    window.getSelection()?.removeAllRanges();
    setInlineEdit({
      paragraphIndex,
      text: (block.textContent ?? "").trim(),
      x: Math.max(8, rect.left),
      y: Math.max(8, rect.top),
      width: Math.max(180, Math.min(rect.width, window.innerWidth - 24)),
      busy: false,
    });
  };

  const commitDocxInlineEdit = async () => {
    const editing = inlineEdit;
    if (!editing || editing.busy) return;
    const originalText = (
      bodyRef.current?.querySelectorAll<HTMLElement>(
        DOCX_QUOTE_BLOCK_SELECTOR,
      )[editing.paragraphIndex]?.textContent ?? ""
    ).trim();
    if (editing.text === originalText) {
      setInlineEdit(null);
      return;
    }
    setInlineEdit((prev) => (prev ? { ...prev, busy: true, error: undefined } : prev));
    const result = await applyInlineOfficeEdit(file, {
      op: "set",
      path: `/body/p[${editing.paragraphIndex + 1}]`,
      props: { text: editing.text },
    });
    if (!result.ok) {
      setInlineEdit((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              error: result.error ?? t("office.docxInlineEditFailed", "段落编辑失败"),
            }
          : prev,
      );
      return;
    }
    setInlineEdit(null);
  };

  const handleQuoteDocxSelection = () => {
    const quote = selectionQuote;
    if (!quote || !isOfficePreview) return;
    if (composerRefs.length >= OFFICE_CONTEXT_MAX_REFS) return;
    const ref = contextRefFromFile(
      file,
      quote.page !== undefined || quote.paragraphIndex !== undefined
        ? {
            kind: "docx",
            ...(quote.page !== undefined ? { page: quote.page } : {}),
            ...(quote.paragraphIndex !== undefined
              ? { paragraphIndex: quote.paragraphIndex }
              : {}),
          }
        : null,
      { source: "selection", excerpt: quote.text },
    );
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(
      t("office.docxQuoteSelectionPrompt", "请帮我解释这段选中内容："),
    );
    setSelectionQuote(null);
    window.getSelection()?.removeAllRanges();
  };

  const handleEditDocxSelection = () => {
    const quote = selectionQuote;
    if (!quote || !isOfficePreview) return;
    if (composerRefs.length >= OFFICE_CONTEXT_MAX_REFS) return;
    const ref = contextRefFromFile(
      file,
      quote.page !== undefined || quote.paragraphIndex !== undefined
        ? {
            kind: "docx",
            ...(quote.page !== undefined ? { page: quote.page } : {}),
            ...(quote.paragraphIndex !== undefined
              ? { paragraphIndex: quote.paragraphIndex }
              : {}),
          }
        : null,
      { source: "selection", excerpt: quote.text },
    );
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(
      t("office.docxEditSelectionPrompt", "请按我的要求修改这段选中内容："),
    );
    setSelectionQuote(null);
    window.getSelection()?.removeAllRanges();
  };

  const renderedPages = pages ?? [html ?? ""];
  const totalPages = renderedPages.length;
  const pageMeta = resolveDocxPageMeta(renderedPages, pageSections, chrome);
  const pageStyleRefs = collectDocxStyleRefsByPage(renderedPages);

  return (
    <div className="relative flex h-full min-h-0">
      {headings.length >= 2 && (
        <aside
          data-testid="docx-outline"
          aria-label={t("office.docxOutline", "文档大纲")}
          className="office-preview-scroll hidden w-52 shrink-0 overflow-auto border-r border-gray-200 bg-gray-50 px-2 py-3 text-xs dark:border-neutral-700 dark:bg-neutral-900 md:block"
        >
          <p className="mb-2 px-1 font-medium text-gray-500 dark:text-gray-400">
            {t("office.docxOutline", "文档大纲")}
          </p>
          <nav className="space-y-0.5">
            {headings.map((heading) => {
              const active = activeHeadingId === heading.id;
              return (
                <button
                  key={heading.id}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => scrollToHeading(heading.id)}
                  title={heading.text}
                  style={{ paddingLeft: `${(heading.level - 1) * 10 + 6}px` }}
                  className={`block w-full truncate rounded py-1 pr-1 text-left ${
                    active
                      ? "bg-blue-50 font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                      : "text-gray-700 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-neutral-800"
                  }`}
                >
                  {heading.text}
                </button>
              );
            })}
          </nav>
        </aside>
      )}
      <div
        ref={scrollRef}
        className="h-full min-w-0 flex-1 overflow-auto office-preview-scroll bg-gray-100 dark:bg-neutral-900"
        data-testid="docx-preview-scroll"
        onClick={handleDocxContentClick}
        onMouseUp={captureDocxSelection}
        onDoubleClick={handleDocxDoubleClick}
      >
        <div
          ref={bodyRef}
          data-testid="docx-pages"
          className="flex min-h-full flex-col items-center gap-4 px-4 py-5 md:px-6 md:py-6"
        >
          {renderedPages.map((pageHtml, index) => {
            const pageNumber = index + 1;
            const meta = pageMeta[index]!;
            const { section, pageNumber: logicalPageNumber, isFirstOfSection } =
              meta;
            const isFirst = isFirstOfSection && section.titlePage;
            const isEven =
              section.evenAndOddHeaders &&
              logicalPageNumber % 2 === 0 &&
              !isFirst;
            const headerHtml = isFirst
              ? section.firstHeaderHtml
              : isEven
                ? section.evenHeaderHtml
                : section.headerHtml;
            const footerHtml = isFirst
              ? section.firstFooterHtml
              : isEven
                ? section.evenFooterHtml
                : section.footerHtml;
            const headerMaxHeight = Math.max(
              14,
              section.marginTop - section.headerDistance - 2,
            );
            const footerMaxHeight = Math.max(
              14,
              section.marginBottom - section.footerDistance - 2,
            );
            return (
              <article
                key={index}
                className="office-docx-paper relative shrink-0 rounded-sm bg-white text-gray-900"
                style={{
                  width: section.pageWidth,
                  minHeight: section.pageHeight,
                  padding: `${section.marginTop}px ${section.marginRight}px ${section.marginBottom}px ${section.marginLeft}px`,
                  zoom: zoom / 100,
                }}
                data-testid="docx-paper"
                data-page={pageNumber}
                data-logical-page={logicalPageNumber}
                data-zoom={zoom}
              >
                {headerHtml && (
                  <div
                    data-testid="docx-page-header"
                    className="docx-page-header pointer-events-none absolute overflow-hidden text-gray-500"
                    style={{
                      top: section.headerDistance,
                      left: section.marginLeft,
                      right: section.marginRight,
                      maxHeight: headerMaxHeight,
                      fontSize: 12,
                      lineHeight: 1.35,
                    }}
                    dangerouslySetInnerHTML={{
                      __html: fillDocxPageTokens(
                        headerHtml,
                        logicalPageNumber,
                        totalPages,
                        section.pageNumberFormat,
                        meta.sectionPageCount,
                        {
                          styleRefs: pageStyleRefs[index],
                          sectionNumber: meta.sectionIndex + 1,
                        },
                      ),
                    }}
                  />
                )}
                <div
                  className="office-docx-body"
                  dangerouslySetInnerHTML={{ __html: pageHtml }}
                />
                {footerHtml && (
                  <div
                    data-testid="docx-page-footer"
                    className="docx-page-footer pointer-events-none absolute overflow-hidden text-gray-500"
                    style={{
                      bottom: section.footerDistance,
                      left: section.marginLeft,
                      right: section.marginRight,
                      maxHeight: footerMaxHeight,
                      fontSize: 12,
                      lineHeight: 1.35,
                    }}
                    dangerouslySetInnerHTML={{
                      __html: fillDocxPageTokens(
                        footerHtml,
                        logicalPageNumber,
                        totalPages,
                        section.pageNumberFormat,
                        meta.sectionPageCount,
                        {
                          styleRefs: pageStyleRefs[index],
                          sectionNumber: meta.sectionIndex + 1,
                        },
                      ),
                    }}
                  />
                )}
              </article>
            );
          })}
        </div>
      </div>
      {commentsOpen && comments.length > 0 && (
        <aside
          data-testid="docx-comments"
          aria-label={t("office.docxComments", "批注")}
          className="office-preview-scroll hidden w-64 shrink-0 overflow-auto border-l border-gray-200 bg-sky-50/50 px-3 py-3 text-xs dark:border-neutral-700 dark:bg-neutral-900 md:block"
        >
          <p className="mb-2 font-medium text-gray-500 dark:text-gray-400">
            {t("office.docxComments", "批注")}（{comments.length}）
          </p>
          <div className="space-y-2">
            {comments.map((comment) => (
              <div
                key={comment.id}
                data-testid="docx-comment"
                className="rounded border border-gray-200 bg-white p-2 dark:border-neutral-700 dark:bg-neutral-950"
              >
                {(comment.author || comment.date) && (
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-gray-500 dark:text-gray-400">
                    {comment.author && (
                      <span className="font-medium">{comment.author}</span>
                    )}
                    {comment.date && (
                      <span>{formatCommentTime(comment.date)}</span>
                    )}
                  </div>
                )}
                {comment.quote && (
                  <blockquote className="mb-1 border-l-2 border-sky-300 pl-1.5 text-[11px] text-gray-500 dark:text-gray-400">
                    {comment.quote}
                  </blockquote>
                )}
                <p className="whitespace-pre-wrap leading-relaxed text-gray-700 dark:text-gray-300">
                  {comment.text}
                </p>
              </div>
            ))}
          </div>
        </aside>
      )}
      <div className="pointer-events-none absolute right-3 top-2 z-20 flex items-center justify-end gap-1">
        {comments.length > 0 && (
          <button
            type="button"
            data-testid="docx-comments-toggle"
            aria-pressed={commentsOpen}
            onClick={() => setCommentsOpen((value) => !value)}
            title={t("office.docxComments", "批注")}
            className={`pointer-events-auto flex h-7 items-center gap-1 rounded-full border px-2 text-xs shadow-sm transition-colors ${
              commentsOpen
                ? "border-sky-500 bg-sky-50 text-sky-600 dark:bg-sky-900/30 dark:text-sky-300"
                : "border-gray-200 bg-white text-gray-500 hover:bg-gray-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-gray-300 dark:hover:bg-neutral-800"
            }`}
          >
            {t("office.docxComments", "批注")}
            <span className="rounded bg-sky-500 px-1 text-[10px] text-white">
              {comments.length}
            </span>
          </button>
        )}
        {searchOpen ? (
          <div className="pointer-events-auto flex items-center gap-1 rounded border border-gray-200 bg-white px-2 py-1 text-xs shadow-sm dark:border-neutral-700 dark:bg-neutral-900">
            <input
              ref={searchInputRef}
              autoFocus
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  stepSearchMatch(event.shiftKey ? -1 : 1);
                } else if (event.key === "Escape") {
                  closeSearch();
                }
              }}
              placeholder={t("office.docxSearchPlaceholder", "在文档中搜索")}
              aria-label={t("office.docxSearchPlaceholder", "在文档中搜索")}
              data-testid="docx-search-input"
              className="h-6 w-36 rounded border border-gray-300 px-2 text-xs text-gray-700 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-200"
            />
            <SearchOptionToggles
              value={searchOptions}
              onChange={(next) => {
                setSearchOptions(next);
                setActiveOccurrence(searchQuery.trim() ? 0 : -1);
              }}
              testIdPrefix="docx-search"
            />
            <span
              data-testid="docx-search-count"
              className="min-w-[44px] text-center text-[11px] text-gray-500 dark:text-gray-400"
            >
              {searchQuery.trim()
                ? regexInvalid
                  ? t("office.codeSearchInvalidRegex", "正则表达式无效")
                  : matchCount > 0
                    ? t("office.docxSearchPosition", "{{current}} / {{total}}", {
                        current: activeOccurrence + 1,
                        total: matchCount,
                      })
                    : t("office.docxSearchNoResult", "无结果")
                : ""}
            </span>
            <button
              type="button"
              onClick={() => stepSearchMatch(-1)}
              disabled={matchCount === 0}
              aria-label={t("office.docxSearchPrev", "上一个匹配")}
              className={searchNavButtonClass}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 15l7-7 7 7" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => stepSearchMatch(1)}
              disabled={matchCount === 0}
              aria-label={t("office.docxSearchNext", "下一个匹配")}
              className={searchNavButtonClass}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            <button
              type="button"
              onClick={closeSearch}
              aria-label={t("common.close", "关闭")}
              className={searchNavButtonClass}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-testid="docx-search-toggle"
            onClick={() => setSearchOpen(true)}
            title={t("office.docxSearch", "搜索")}
            aria-label={t("office.docxSearch", "搜索")}
            className="pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full border border-gray-200 bg-white text-gray-500 shadow-sm hover:bg-gray-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-gray-300 dark:hover:bg-neutral-800"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="h-3.5 w-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z"
              />
            </svg>
          </button>
        )}
      </div>
      {inlineEdit && isOfficePreview && (
        <div
          data-testid="docx-inline-editor"
          className="fixed z-50 flex flex-col gap-1 rounded-md border border-blue-400 bg-white p-1.5 shadow-lg dark:border-blue-700 dark:bg-neutral-900"
          style={{ left: inlineEdit.x, top: inlineEdit.y, width: inlineEdit.width }}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <textarea
            data-testid="docx-inline-editor-input"
            autoFocus
            value={inlineEdit.text}
            disabled={inlineEdit.busy}
            aria-label={t("office.docxInlineEdit", "编辑段落文本")}
            onChange={(event) =>
              setInlineEdit((prev) =>
                prev ? { ...prev, text: event.target.value } : prev,
              )
            }
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setInlineEdit(null);
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void commitDocxInlineEdit();
              }
            }}
            rows={2}
            className="min-h-[48px] w-full resize-y rounded border border-gray-300 px-1.5 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
          />
          <div className="flex items-center gap-1 text-[10px] text-gray-500">
            <button
              type="button"
              data-testid="docx-inline-editor-save"
              disabled={inlineEdit.busy}
              onClick={() => void commitDocxInlineEdit()}
              className="rounded bg-blue-600 px-1.5 py-0.5 text-white hover:bg-blue-700 disabled:opacity-40"
            >
              {t("office.docxInlineEditSave", "应用修改")}
            </button>
            <button
              type="button"
              data-testid="docx-inline-editor-cancel"
              disabled={inlineEdit.busy}
              onClick={() => setInlineEdit(null)}
              className="rounded border border-gray-300 px-1.5 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-neutral-600 dark:hover:bg-neutral-800"
            >
              {t("common.cancel", "取消")}
            </button>
            <span className="text-gray-400">
              {t("office.docxInlineEditHint", "Enter 应用 · Shift+Enter 换行 · Esc 取消")}
            </span>
          </div>
          {inlineEdit.error && (
            <div
              role="alert"
              data-testid="docx-inline-editor-error"
              className="text-[10px] text-red-600 dark:text-red-400"
            >
              {inlineEdit.error}
            </div>
          )}
        </div>
      )}
      {selectionQuote && isOfficePreview && (
        <>
          <button
            type="button"
            data-testid="docx-quote-selection"
            disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleQuoteDocxSelection}
            style={{ left: selectionQuote.x, top: selectionQuote.y }}
            title={
              composerRefs.length >= OFFICE_CONTEXT_MAX_REFS
                ? t("office.contextRefLimit", "单条消息最多引用 5 个文件")
                : t("office.docxQuoteSelection", "引用给 AI")
            }
            className="fixed z-50 rounded-md bg-blue-600 px-2 py-1 text-xs text-white shadow-md hover:bg-blue-700 disabled:opacity-40"
          >
            {t("office.docxQuoteSelection", "引用给 AI")}
          </button>
          <button
            type="button"
            data-testid="docx-edit-selection"
            disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleEditDocxSelection}
            style={{ left: selectionQuote.x, top: selectionQuote.y + 30 }}
            title={t("office.docxEditSelection", "让 AI 修改选中内容")}
            className="fixed z-50 rounded-md bg-indigo-600 px-2 py-1 text-xs text-white shadow-md hover:bg-indigo-700 disabled:opacity-40"
          >
            {t("office.docxEditSelection", "让 AI 修改")}
          </button>
        </>
      )}
    </div>
  );
}
