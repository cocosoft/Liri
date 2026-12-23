/**
 * PptxRenderer — .pptx 幻灯片预览（主舞台 + 缩略图导航 + 键盘翻页）
 * 使用 pptx-viewer 的 loadPresentation + getThumbnails 生成 SVG，清洗后展示。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { markStart } from "../../../../hooks/usePerformanceMarks";
import {
  inlinePptxBlobImages,
  normalizePptxForPreview,
} from "../../../../utils/pptxPreviewNormalize";
import { fitPptxSvgTextOverflow } from "../../../../utils/pptxSvgTextFit";
import { sanitizePptxSvg } from "./purifyConfig";
import {
  loadOfficeFileBytes,
  type OfficeRendererSource,
} from "./officeRendererSource";
import { handleClientError } from "../../../../utils/handleError";
import { extractPptxNotes } from "../../../../utils/pptxNotes";
import { extractPptxHiddenSlides } from "../../../../utils/pptxSlideMeta";
import { resolvePptxKeyAction } from "../pptxKeyNav";
import {
  collectPptxMatchSlides,
  countMatchesBySlide,
  extractSlideTexts,
  highlightSlideSvg,
} from "../pptxSearch";
import { usePreviewFindShortcut } from "../../../../hooks/usePreviewFindShortcut";
import { hasValidSearchPattern } from "../../../ChatArea/pdfSearch";
import SearchOptionToggles, {
  DEFAULT_SEARCH_MATCH_OPTIONS,
  type SearchMatchOptionsState,
} from "../../../ChatArea/SearchOptionToggles";

const SLIDE_SEPARATOR = "|||PPTX_SLIDE|||";
/** 预览缓存载荷版本（分组展开/文本溢出/隐藏页标记后旧缓存需回源重解析） */
const PPTX_PREVIEW_CACHE_VERSION = 4;

interface PptxCacheMeta {
  notes: string[];
  hiddenSlides: boolean[];
}

function parsePptxCacheMeta(raw: string | undefined): PptxCacheMeta | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version ===
        PPTX_PREVIEW_CACHE_VERSION
    ) {
      const notes = (parsed as { notes?: unknown }).notes;
      if (Array.isArray(notes) && notes.every((item) => typeof item === "string")) {
        const hiddenRaw = (parsed as { hiddenSlides?: unknown }).hiddenSlides;
        const hiddenSlides =
          Array.isArray(hiddenRaw) &&
          hiddenRaw.every((item) => typeof item === "boolean")
            ? hiddenRaw
            : [];
        return { notes, hiddenSlides };
      }
    }
  } catch {
    // @ignore-catch — 缓存备注数据损坏时视为旧缓存并回源重解析
  }
  return null;
}

interface PptxRendererProps {
  file: FileInfo;
  /** 自定义二进制来源（聊天文件面板按绝对路径读取）；提供后不读写办公预览缓存 */
  source?: OfficeRendererSource;
  /** 缩放百分比（100 = 适应舞台宽度；办公模块工具栏传入） */
  zoom?: number;
}

export function PptxRenderer({ file, source, zoom = 100 }: PptxRendererProps) {
  const { t } = useTranslation();
  const { previewCache, addToCache, setPreviewState } = useOfficeStore();
  const useOfficeCache = !source;
  const [thumbnails, setThumbnails] = useState<string[] | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [notes, setNotes] = useState<string[]>([]);
  const [hiddenSlides, setHiddenSlides] = useState<boolean[]>([]);
  const [skipHidden, setSkipHidden] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1);
  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  usePreviewFindShortcut(!presenting, searchInputRef, openSearch);

  useEffect(() => {
    let cancelled = false;
    /** 用于 cleanup 释放 blob URL 资源 */
    let presentation: Awaited<
      ReturnType<typeof import("pptx-viewer").loadPresentation>
    > | null = null;

    setThumbnails(null);
    setActiveIndex(0);
    setSearchOpen(false);
    setSearchQuery("");
    setActiveMatchIndex(-1);
    setNotes([]);
    setHiddenSlides([]);
    setSkipHidden(false);
    setNotesOpen(false);
    setError(null);
    setLoading(true);
    if (useOfficeCache) setPreviewState("loading");

    async function load() {
      try {
        // 先查缓存（旧版缓存缺少分组展开/文本溢出修复，解析失败时回源重解析）
        const cached = useOfficeCache ? previewCache[file.id] : undefined;
        if (cached && cached.mtime === file.mtime) {
          const cachedMeta = parsePptxCacheMeta(cached.data);
          if (cachedMeta) {
            if (cancelled) return;
            setNotes(cachedMeta.notes);
            setHiddenSlides(cachedMeta.hiddenSlides);
            setThumbnails(cached.html.split(SLIDE_SEPARATOR));
            setLoading(false);
            setPreviewState("success");
            return;
          }
        }

        const doneDownload = markStart("doc-download");
        const arrayBuffer = await loadOfficeFileBytes(
          file,
          source,
          t("office.pptxLoadFailed", "演示文稿加载失败"),
        );
        doneDownload();
        if (cancelled) return;

        const slideNotes = extractPptxNotes(arrayBuffer);
        const slideHidden = extractPptxHiddenSlides(arrayBuffer);

        const doneParse = markStart("doc-purify");
        const pptxViewer = await import("pptx-viewer");
        presentation = await pptxViewer.loadPresentation(
          normalizePptxForPreview(arrayBuffer),
        );
        doneParse();

        if (cancelled) return;

        // 生成缩略图 SVG（宽度 720px）
        const svgs = pptxViewer.getThumbnails(presentation, 720);
        const svgStrings = await Promise.all(
          svgs.map(async (svg) => {
            svg.setAttribute("width", "100%");
            // 高度由容器 CSS（h-auto）按 viewBox 比例决定；SVG height="auto" 非法长度会刷控制台错误
            svg.removeAttribute("height");
            const raw = new XMLSerializer().serializeToString(svg);
            // R6 修复：SVG 经 DOMPurify 白名单清洗（需保留 foreignObject 内的文本/表格，
            // 并继续过滤事件属性/外链）。裸插 dangerouslySetInnerHTML 即 XSS。
            // 先清洗再内联数据 URI：避免 DOMPurify 解析大体积 base64 载荷拖慢加载
            const sanitized = sanitizePptxSvg(raw);
            // 修复 PowerPoint 允许溢出但 pptx-viewer 固定高度裁掉的文本框
            const fitted = fitPptxSvgTextOverflow(sanitized);
            // 将 blob: 图片内联为 data URI：cleanup() 会 revoke blob URL，缓存后再打开会丢图
            return inlinePptxBlobImages(fitted);
          }),
        );

        // 用分隔符合并存入缓存（备注 JSON 放 data，缓存命中时仍可展示）
        if (useOfficeCache) {
          addToCache(
            file.id,
            svgStrings.join(SLIDE_SEPARATOR),
            file.mtime,
            JSON.stringify({
              version: PPTX_PREVIEW_CACHE_VERSION,
              notes: slideNotes,
              hiddenSlides: slideHidden,
            }),
          );
        }

        if (cancelled) return;
        setThumbnails(svgStrings);
        setNotes(slideNotes);
        setHiddenSlides(slideHidden);
        if (useOfficeCache) setPreviewState("success");
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "views:office:PptxRenderer",
          action: "render",
        });
        const msg =
          err instanceof Error
            ? err.message
            : t("office.pptxLoadFailed", "演示文稿加载失败");
        setError(msg);
        if (useOfficeCache) setPreviewState("error", msg);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
      presentation?.cleanup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.mtime, source]);

  const slideCount = thumbnails?.length ?? 0;
  const slideTexts = useMemo(
    () => (thumbnails ? extractSlideTexts(thumbnails) : []),
    [thumbnails],
  );
  const matchSlides = useMemo(
    () => collectPptxMatchSlides(slideTexts, searchQuery, searchOptions),
    [slideTexts, searchQuery, searchOptions],
  );
  const matchCount = matchSlides.length;
  const matchCountBySlide = useMemo(
    () => countMatchesBySlide(matchSlides, slideCount),
    [matchSlides, slideCount],
  );

  const goToSlide = useCallback(
    (index: number) => {
      const max = Math.max(0, slideCount - 1);
      setActiveIndex(Math.min(max, Math.max(0, index)));
      setActiveMatchIndex(-1);
    },
    [slideCount],
  );

  const resolveStepIndex = useCallback(
    (from: number, delta: number, skip: boolean): number => {
      let index = from + delta;
      while (index >= 0 && index < slideCount) {
        if (!skip || !hiddenSlides[index]) return index;
        index += delta;
      }
      return from;
    },
    [hiddenSlides, slideCount],
  );
  const goStep = useCallback(
    (delta: number) => {
      setActiveIndex((prev) => resolveStepIndex(prev, delta, skipHidden));
      setActiveMatchIndex(-1);
    },
    [resolveStepIndex, skipHidden],
  );
  const hasHiddenSlides = hiddenSlides.some(Boolean);
  const firstSlideIndex = useMemo(() => {
    if (!skipHidden) return 0;
    const index = hiddenSlides.findIndex((hidden) => !hidden);
    return index >= 0 ? index : 0;
  }, [hiddenSlides, skipHidden]);
  const lastSlideIndex = useMemo(() => {
    if (!skipHidden) return Math.max(0, slideCount - 1);
    for (let i = slideCount - 1; i >= 0; i -= 1) {
      if (!hiddenSlides[i]) return i;
    }
    return Math.max(0, slideCount - 1);
  }, [hiddenSlides, skipHidden, slideCount]);
  const toggleSkipHidden = () => {
    const next = !skipHidden;
    setSkipHidden(next);
    if (next && hiddenSlides[activeIndex]) {
      const forward = resolveStepIndex(activeIndex, 1, true);
      const target =
        forward !== activeIndex
          ? forward
          : resolveStepIndex(activeIndex, -1, true);
      if (target !== activeIndex) {
        setActiveIndex(target);
        setActiveMatchIndex(-1);
      }
    }
  };

  /** 搜索条件变化：自动跳到第一个命中页并重置当前命中序号 */
  useEffect(() => {
    if (!searchQuery.trim() || matchSlides.length === 0) {
      setActiveMatchIndex(-1);
      return;
    }
    setActiveMatchIndex(0);
    setActiveIndex(matchSlides[0]!);
  }, [matchSlides, searchQuery]);

  const stepMatch = (delta: number) => {
    if (matchCount === 0) return;
    const base =
      activeMatchIndex < 0 ? (delta > 0 ? -1 : 0) : activeMatchIndex;
    const next = (((base + delta) % matchCount) + matchCount) % matchCount;
    setActiveMatchIndex(next);
    setActiveIndex(matchSlides[next]!);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    setActiveMatchIndex(-1);
  };

  const regexInvalid =
    searchQuery.trim() !== "" &&
    searchOptions.regex &&
    !hasValidSearchPattern(searchQuery, searchOptions);

  const searchNavButtonClass =
    "flex h-6 w-6 items-center justify-center rounded border border-gray-200 bg-white text-gray-600 hover:bg-gray-100 disabled:opacity-40 dark:border-neutral-700 dark:bg-neutral-900 dark:text-gray-300 dark:hover:bg-neutral-800";

  /** 同步浏览器全屏状态（Esc 退出全屏同样走 fullscreenchange） */
  useEffect(() => {
    const onFullscreenChange = () => {
      setPresenting(document.fullscreenElement === rootRef.current);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const enterFullscreen = useCallback(async () => {
    const root = rootRef.current;
    if (!root || typeof root.requestFullscreen !== "function") return;
    try {
      await root.requestFullscreen();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:PptxRenderer",
        action: "enterFullscreen",
      });
    }
  }, []);

  const exitFullscreen = useCallback(async () => {
    if (
      document.fullscreenElement &&
      typeof document.exitFullscreen === "function"
    ) {
      try {
        await document.exitFullscreen();
      } catch (err) {
        handleClientError(err, {
          module: "views:office:PptxRenderer",
          action: "exitFullscreen",
        });
      }
    }
  }, []);

  /** 键盘翻页（避开输入框/可编辑区域） */
  useEffect(() => {
    if (slideCount === 0) return;
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const action = resolvePptxKeyAction(e.key, presenting);
      if (!action) return;
      e.preventDefault();
      if (action === "prev") goStep(-1);
      else if (action === "next") goStep(1);
      else if (action === "first") goToSlide(firstSlideIndex);
      else goToSlide(lastSlideIndex);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [firstSlideIndex, goStep, goToSlide, lastSlideIndex, presenting, slideCount]);

  /** 缩略图栏跟随当前页滚动 */
  useEffect(() => {
    const thumb = document.querySelector<HTMLElement>(
      `[data-slide-thumb="${activeIndex}"]`,
    );
    thumb?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  /** 当前命中在本页内的序号（用于区分高亮当前命中项） */
  const activeOccurrenceOnSlide = useMemo(() => {
    if (activeMatchIndex < 0 || activeMatchIndex >= matchSlides.length) {
      return -1;
    }
    const slideIndex = matchSlides[activeMatchIndex]!;
    if (slideIndex !== activeIndex) return -1;
    let occurrence = 0;
    for (let i = 0; i < activeMatchIndex; i += 1) {
      if (matchSlides[i] === slideIndex) occurrence += 1;
    }
    return occurrence;
  }, [activeMatchIndex, activeIndex, matchSlides]);

  const currentSlide = useMemo(() => {
    const raw = thumbnails?.[activeIndex] ?? thumbnails?.[0];
    if (!raw) return "";
    if (!searchQuery.trim() || (matchCountBySlide[activeIndex] ?? 0) === 0) {
      return raw;
    }
    return highlightSlideSvg(
      raw,
      searchQuery,
      searchOptions,
      activeOccurrenceOnSlide,
    );
  }, [
    thumbnails,
    activeIndex,
    searchQuery,
    searchOptions,
    matchCountBySlide,
    activeOccurrenceOnSlide,
  ]);

  /** 当前命中高亮滚入舞台视口 */
  useEffect(() => {
    if (activeMatchIndex < 0) return;
    const mark = stageRef.current?.querySelector(
      ".pptx-search-mark-active, .pptx-search-mark",
    );
    mark?.scrollIntoView?.({ block: "center", inline: "center" });
  }, [activeIndex, activeMatchIndex, currentSlide]);

  if (loading) {
    return (
      <div
        role="status"
        className="flex items-center justify-center h-full text-gray-400"
      >
        {t("common.loading", "加载中...")}
      </div>
    );
  }

  if (error || !thumbnails) {
    return (
      <div className="flex items-center justify-center h-full text-gray-400 px-4 text-center">
        {error ?? t("office.pptxRenderFailed", "无法渲染演示文稿")}
      </div>
    );
  }

  if (thumbnails.length === 0) {
    return (
      <div className="flex items-center justify-center h-full text-gray-400">
        {t("office.pptxRenderFailed", "无法渲染演示文稿")}
      </div>
    );
  }

  const currentNote = notes[activeIndex] ?? "";
  const hasNotes = notes.some((note) => note.trim().length > 0);
  const canGoPrev = resolveStepIndex(activeIndex, -1, skipHidden) !== activeIndex;
  const canGoNext = resolveStepIndex(activeIndex, 1, skipHidden) !== activeIndex;

  return (
    <div
      ref={rootRef}
      className={`relative h-full flex flex-col ${
        presenting ? "bg-black" : "bg-gray-100 dark:bg-neutral-900"
      }`}
      data-testid="pptx-preview"
      data-presenting={presenting ? "true" : undefined}
    >
      {/* 顶部信息栏（全屏放映时隐藏） */}
      {!presenting && (
        <div className="flex shrink-0 items-center justify-between border-b border-gray-200 bg-white px-3 py-1.5 text-xs text-gray-600 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400">
          <span>{t("office.pptxPageCount", "共 {{count}} 页", { count: slideCount })}</span>
          <div className="flex items-center gap-2">
            {hasHiddenSlides && (
              <button
                type="button"
                data-testid="pptx-skip-hidden"
                aria-pressed={skipHidden}
                onClick={toggleSkipHidden}
                title={t("office.pptxSkipHiddenHint", "翻页时跳过标记为隐藏的幻灯片")}
                className={`rounded border px-1.5 py-0.5 transition-colors ${
                  skipHidden
                    ? "border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "border-gray-200 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
                }`}
              >
                {t("office.pptxSkipHidden", "跳过隐藏页")}
              </button>
            )}
            <button
              type="button"
              data-testid="pptx-fullscreen-toggle"
              onClick={() => void enterFullscreen()}
              className="rounded border border-gray-200 px-1.5 py-0.5 transition-colors hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
            >
              {t("office.pptxFullscreen", "全屏放映")}
            </button>
            {hasNotes && (
              <button
                type="button"
                data-testid="pptx-notes-toggle"
                aria-pressed={notesOpen}
                onClick={() => setNotesOpen((value) => !value)}
                className={`rounded border px-1.5 py-0.5 transition-colors ${
                  notesOpen
                    ? "border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "border-gray-200 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
                }`}
              >
                {t("office.pptxNotes", "演讲者备注")}
              </button>
            )}
            <span data-testid="pptx-page-indicator">
              {t("office.pptxPageIndex", "第 {{index}} 页", {
                index: activeIndex + 1,
              })}
            </span>
          </div>
        </div>
      )}

      {/* 幻灯片搜索（悬浮于舞台右上角；全屏放映时隐藏） */}
      {!presenting && (
        <div className="pointer-events-none absolute right-3 top-10 z-20 flex justify-end">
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
                    stepMatch(event.shiftKey ? -1 : 1);
                  } else if (event.key === "Escape") {
                    closeSearch();
                  }
                }}
                placeholder={t("office.pptxSearchPlaceholder", "在幻灯片中搜索")}
                aria-label={t("office.pptxSearchPlaceholder", "在幻灯片中搜索")}
                data-testid="pptx-search-input"
                className="h-6 w-36 rounded border border-gray-300 px-2 text-xs text-gray-700 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-200"
              />
              <SearchOptionToggles
                value={searchOptions}
                onChange={(next) => {
                  setSearchOptions(next);
                  setActiveMatchIndex(-1);
                }}
                testIdPrefix="pptx-search"
              />
              <span
                data-testid="pptx-search-count"
                className="min-w-[44px] text-center text-[11px] text-gray-500 dark:text-gray-400"
              >
                {searchQuery.trim()
                  ? regexInvalid
                    ? t("office.codeSearchInvalidRegex", "正则表达式无效")
                    : matchCount > 0
                      ? t("office.docxSearchPosition", "{{current}} / {{total}}", {
                          current: activeMatchIndex >= 0 ? activeMatchIndex + 1 : 1,
                          total: matchCount,
                        })
                      : t("office.docxSearchNoResult", "无结果")
                  : ""}
              </span>
              <button
                type="button"
                data-testid="pptx-search-prev"
                onClick={() => stepMatch(-1)}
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
                data-testid="pptx-search-next"
                onClick={() => stepMatch(1)}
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
                data-testid="pptx-search-close"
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
              data-testid="pptx-search-toggle"
              onClick={() => setSearchOpen(true)}
              title={t("office.pptxSearch", "搜索幻灯片")}
              aria-label={t("office.pptxSearch", "搜索幻灯片")}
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
      )}

      <div className="flex flex-1 min-h-0">
        {/* 缩略图导航（窄屏与全屏放映时隐藏） */}
        {!presenting && (
          <aside
            aria-label={t("office.pptxThumbs", "幻灯片缩略图")}
            className="hidden w-[148px] shrink-0 space-y-2 overflow-y-auto border-r border-gray-200 bg-gray-50 p-2 md:block dark:border-gray-700 dark:bg-gray-950 office-preview-scroll"
          >
            {thumbnails.map((svgStr, i) => {
              const active = i === activeIndex;
              return (
                <button
                  key={i}
                  type="button"
                  data-slide-thumb={i}
                  data-hidden-slide={hiddenSlides[i] ? "true" : undefined}
                  aria-label={t("office.pptxPageIndex", "第 {{index}} 页", {
                    index: i + 1,
                  })}
                  aria-current={active ? "true" : undefined}
                  onClick={() => goToSlide(i)}
                  className={`relative block w-full overflow-hidden rounded border bg-white text-left transition-shadow ${
                    active
                      ? "border-blue-500 ring-2 ring-blue-400"
                      : "border-gray-200 hover:border-blue-300 dark:border-gray-700"
                  }`}
                >
                  <span className="block border-b border-gray-100 px-1.5 py-0.5 text-[10px] text-gray-400">
                    {i + 1}
                  </span>
                  {hiddenSlides[i] && (
                    <span
                      data-testid={`pptx-hidden-badge-${i}`}
                      className="absolute left-1 top-6 rounded bg-gray-700/80 px-1 text-[10px] text-white"
                    >
                      {t("office.pptxHiddenSlide", "隐藏")}
                    </span>
                  )}
                  {matchCountBySlide[i] > 0 && (
                    <span
                      data-testid={`pptx-thumb-match-${i}`}
                      className="absolute right-1 top-1 rounded bg-yellow-400 px-1 text-[10px] font-medium text-gray-900"
                    >
                      {matchCountBySlide[i]}
                    </span>
                  )}
                  <span
                    className="block [&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
                    dangerouslySetInnerHTML={{ __html: svgStr }}
                  />
                </button>
              );
            })}
          </aside>
        )}

        {/* 主舞台 */}
        <section className="relative flex flex-1 min-w-0 flex-col min-h-0">
          <div
            ref={stageRef}
            tabIndex={0}
            data-testid="pptx-stage"
            onClick={() => {
              // 放映态点击舞台翻到下一页（与幻灯片放映习惯一致）
              if (presenting) goStep(1);
            }}
            className={`flex flex-1 min-h-0 items-center justify-center overflow-auto outline-none office-preview-scroll ${
              presenting ? "cursor-pointer p-2 md:p-4" : "p-4 md:p-8"
            }`}
          >
            <div
              className={`w-full overflow-hidden bg-white shadow-lg [&>svg]:block [&>svg]:h-auto [&>svg]:w-full ${
                presenting
                  ? "max-w-[min(100%,1600px)] rounded-none"
                  : "max-w-[960px] rounded-md"
              }`}
              style={presenting ? undefined : { zoom: zoom / 100 }}
              data-testid="pptx-slide"
              data-zoom={presenting ? 100 : zoom}
              dangerouslySetInnerHTML={{ __html: currentSlide }}
            />
          </div>

          {/* 演讲者备注（当前页有备注或打开面板后展示；全屏放映时隐藏） */}
          {!presenting && notesOpen && (
            <aside
              data-testid="pptx-notes"
              aria-label={t("office.pptxNotes", "演讲者备注")}
              className="office-preview-scroll max-h-40 shrink-0 overflow-auto border-t border-gray-200 bg-amber-50/60 px-4 py-2 dark:border-gray-700 dark:bg-neutral-950"
            >
              <p
                className={`whitespace-pre-wrap text-xs leading-relaxed ${
                  currentNote
                    ? "text-gray-700 dark:text-gray-300"
                    : "text-gray-400 dark:text-gray-500"
                }`}
              >
                {currentNote || t("office.pptxNoNotes", "本页无备注")}
              </p>
            </aside>
          )}

          {/* 底部翻页控制（放映时悬浮在舞台底部） */}
          <div
            className={
              presenting
                ? "absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center justify-center gap-3 rounded-full bg-black/60 px-4 py-1.5 text-xs text-white shadow-lg backdrop-blur"
                : "flex shrink-0 items-center justify-center gap-3 border-t border-gray-200 bg-white py-2 text-xs text-gray-600 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400"
            }
          >
            <button
              type="button"
              onClick={() => goStep(-1)}
              disabled={!canGoPrev}
              aria-label={t("office.pptxPrev", "上一页")}
              className={
                presenting
                  ? "rounded border border-white/30 px-2 py-1 hover:bg-white/10 disabled:opacity-40"
                  : "rounded border border-gray-200 px-2 py-1 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
              }
            >
              ← {t("office.pptxPrev", "上一页")}
            </button>
            <span className="min-w-[52px] text-center">
              {activeIndex + 1} / {slideCount}
            </span>
            <button
              type="button"
              onClick={() => goStep(1)}
              disabled={!canGoNext}
              aria-label={t("office.pptxNext", "下一页")}
              className={
                presenting
                  ? "rounded border border-white/30 px-2 py-1 hover:bg-white/10 disabled:opacity-40"
                  : "rounded border border-gray-200 px-2 py-1 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
              }
            >
              {t("office.pptxNext", "下一页")} →
            </button>
            {presenting && (
              <button
                type="button"
                data-testid="pptx-exit-fullscreen"
                onClick={() => void exitFullscreen()}
                aria-label={t("office.pptxExitFullscreen", "退出全屏")}
                className="rounded border border-white/30 px-2 py-1 hover:bg-white/10"
              >
                {t("office.pptxExitFullscreen", "退出全屏")}
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
