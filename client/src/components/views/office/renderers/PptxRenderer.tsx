/**
 * PptxRenderer — .pptx 幻灯片预览（主舞台 + 缩略图导航 + 键盘翻页）
 * 使用 pptx-viewer 的 loadPresentation + renderSlideWithInheritance 按需生成 SVG：
 * 首屏只渲染当前页，缩略图由 IntersectionObserver + 空闲调度按需渲染，缓存按页存储。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LoadedPresentation } from "pptx-viewer";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { markStart } from "../../../../hooks/usePerformanceMarks";
import {
  inlinePptxBlobImages,
  preparePptxForPreview,
} from "../../../../utils/pptxPreviewNormalize";
import {
  applyPptxCustomGeometry,
  type PptxCustomGeometryShape,
} from "../../../../utils/pptxCustomGeometry";
import { fitPptxSvgTextOverflow } from "../../../../utils/pptxSvgTextFit";
import { sanitizePptxSvg } from "./purifyConfig";
import {
  loadOfficeFileBytes,
  type OfficeRendererSource,
} from "./officeRendererSource";
import { handleClientError } from "../../../../utils/handleError";
import { formatCommentTime } from "../../../../utils/format";
import { extractPptxNotes } from "../../../../utils/pptxNotes";
import { extractPptxHiddenSlides } from "../../../../utils/pptxSlideMeta";
import {
  extractPptxComments,
  type PptxComment,
} from "../../../../utils/pptxComments";
import { resolvePptxKeyAction } from "../pptxKeyNav";
import {
  contextRefFromFile,
  truncateOfficeExcerpt,
  OFFICE_CONTEXT_MAX_REFS,
  OFFICE_CONTEXT_PPT_EXCERPT_MAX,
} from "../officeContext";
import { highlightOfficeFocusElement } from "../officeFocusHighlight";
import { fillOfficeChatInput } from "../officeChatInput";
import { applyInlineOfficeEdit } from "../officeInlineEdit";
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
/** 预览缓存载荷版本（懒渲染按页缓存/分组展开/文本溢出/隐藏页标记/自定义几何） */
const PPTX_PREVIEW_CACHE_VERSION = 37;

interface PptxCacheMeta {
  notes: string[];
  hiddenSlides: boolean[];
  comments: PptxComment[][];
  slideCount: number;
  pages: string[];
}

function parsePptxCacheMeta(
  rawHtml: string,
  rawData: string | undefined,
): PptxCacheMeta | null {
  if (!rawData) return null;
  try {
    const parsed: unknown = JSON.parse(rawData);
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
        const commentsRaw = (parsed as { comments?: unknown }).comments;
        const comments =
          Array.isArray(commentsRaw) &&
          commentsRaw.every(
            (slide) =>
              Array.isArray(slide) &&
              slide.every(
                (comment) =>
                  Boolean(comment) &&
                  typeof comment === "object" &&
                  typeof (comment as { text?: unknown }).text === "string",
              ),
          )
            ? (commentsRaw as PptxComment[][])
            : [];
        const parts = rawHtml ? rawHtml.split(SLIDE_SEPARATOR) : [];
        const countRaw = (parsed as { slideCount?: unknown }).slideCount;
        const slideCount =
          Number.isInteger(countRaw) && (countRaw as number) >= 0
            ? (countRaw as number)
            : parts.length;
        if (slideCount <= 0) return null;
        const pages = Array.from(
          { length: slideCount },
          (_, index) => parts[index] ?? "",
        );
        return { notes, hiddenSlides, comments, slideCount, pages };
      }
    }
  } catch {
    // @ignore-catch — 缓存备注数据损坏时视为旧缓存并回源重解析
  }
  return null;
}

function createPptxSlideRenderer(
  pptxViewer: typeof import("pptx-viewer"),
  presentation: LoadedPresentation,
  width = 720,
): (index: number) => SVGSVGElement | null {
  return (index: number) => {
    const slide = presentation.slides[index];
    if (!slide) return null;
    const ratio =
      presentation.slideSize.width > 0
        ? presentation.slideSize.height / presentation.slideSize.width
        : 9 / 16;
    const layout = slide.layoutId
      ? presentation.slideLayouts.get(slide.layoutId)
      : undefined;
    const master =
      layout?.masterId !== undefined
        ? presentation.slideMasters.get(layout.masterId)
        : presentation.slideMasters.values().next().value;
    return pptxViewer.renderSlideWithInheritance(
      slide,
      presentation.slideSize,
      layout,
      master,
      { width, height: width * ratio },
    );
  };
}

/** 空闲调度（requestIdleCallback 优先，环境不支持时退回短延时） */
function schedulePptxIdle(task: () => void): () => void {
  const globalIdle = globalThis as unknown as {
    requestIdleCallback?: (
      callback: () => void,
      options?: { timeout?: number },
    ) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof globalIdle.requestIdleCallback === "function") {
    const id = globalIdle.requestIdleCallback(task, { timeout: 400 });
    return () => globalIdle.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(task, 16);
  return () => window.clearTimeout(id);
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
  const {
    previewCache,
    addToCache,
    setPreviewState,
    setPreviewAnchor,
    selectedFile,
    composerRefs,
    addComposerContextRef,
    pendingFocusAnchor,
    clearPendingFocusAnchor,
  } = useOfficeStore();
  const useOfficeCache = !source;
  const [slideSvgs, setSlideSvgs] = useState<string[]>([]);
  const [slideCount, setSlideCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const lastFileIdRef = useRef<string | null>(null);
  const [focusHighlightTick, setFocusHighlightTick] = useState(0);
  const [notes, setNotes] = useState<string[]>([]);
  const [hiddenSlides, setHiddenSlides] = useState<boolean[]>([]);
  const [comments, setComments] = useState<PptxComment[][]>([]);
  const [skipHidden, setSkipHidden] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [presenterView, setPresenterView] = useState(false);
  const [stageScale, setStageScale] = useState(1);
  const [stagePan, setStagePan] = useState({ x: 0, y: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1);
  const [presentationTick, setPresentationTick] = useState(0);
  const [inlineEditOpen, setInlineEditOpen] = useState(false);
  const [editingShape, setEditingShape] = useState<{
    shapeIndex: number;
    text: string;
    busy: boolean;
    error?: string;
  } | null>(null);
  const [inlineEditError, setInlineEditError] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const thumbsRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const presentationRef = useRef<LoadedPresentation | null>(null);
  const renderSlideRef = useRef<((index: number) => SVGSVGElement | null) | null>(
    null,
  );
  const customGeometryRef = useRef<Map<number, PptxCustomGeometryShape[]>>(
    new Map(),
  );
  const rehydrateRef = useRef<(() => Promise<void>) | null>(null);
  const rehydratePromiseRef = useRef<Promise<void> | null>(null);
  const pagesRef = useRef<Map<number, string>>(new Map());
  const displayPagesRef = useRef<Map<number, string>>(new Map());
  const inliningRef = useRef<Set<number>>(new Set());
  const pendingThumbRef = useRef<Set<number>>(new Set());
  const idleCancelsRef = useRef<Set<() => void>>(new Set());
  const slideCountRef = useRef(0);
  const notesRef = useRef<string[]>([]);
  const hiddenSlidesRef = useRef<boolean[]>([]);
  const commentsRef = useRef<PptxComment[][]>([]);
  const generationRef = useRef(0);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stageDragRef = useRef<{
    startX: number;
    startY: number;
    panX: number;
    panY: number;
    moved: boolean;
  } | null>(null);
  const stageDragMovedRef = useRef(false);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  usePreviewFindShortcut(!presenting, searchInputRef, openSearch);

  const persistCache = useCallback(
    (immediate: boolean) => {
      if (!useOfficeCache || slideCountRef.current <= 0) return;
      const write = () => {
        const count = slideCountRef.current;
        if (count <= 0) return;
        const pages = Array.from(
          { length: count },
          (_, index) => pagesRef.current.get(index) ?? "",
        );
        addToCache(
          file.id,
          pages.join(SLIDE_SEPARATOR),
          file.mtime,
          JSON.stringify({
            version: PPTX_PREVIEW_CACHE_VERSION,
            notes: notesRef.current,
            hiddenSlides: hiddenSlidesRef.current,
            comments: commentsRef.current,
            slideCount: count,
          }),
        );
      };
      if (immediate) {
        if (persistTimerRef.current) {
          clearTimeout(persistTimerRef.current);
          persistTimerRef.current = null;
        }
        write();
        return;
      }
      if (persistTimerRef.current) return;
      persistTimerRef.current = setTimeout(() => {
        persistTimerRef.current = null;
        write();
      }, 350);
    },
    [addToCache, file.id, file.mtime, useOfficeCache],
  );

  /** 按需渲染单页（先同步产出可显示 SVG，blob 图片再异步内联并写入按页缓存） */
  const ensureSlide = useCallback(
    (index: number, options?: { persistNow?: boolean }): string | null => {
      const count = slideCountRef.current;
      if (index < 0 || index >= count) return null;
      const cached = pagesRef.current.get(index);
      if (cached) return cached;
      const display = displayPagesRef.current.get(index);
      if (display) return display;
      if (inliningRef.current.has(index)) return null;
      const renderer = renderSlideRef.current;
      if (!renderer) return null;
      const svg = renderer(index);
      if (!svg) return null;
      // 用 custGeom 真实路径替换 pptx-viewer 的矩形占位（漏斗/图标等自由图形）
      applyPptxCustomGeometry(svg, customGeometryRef.current.get(index));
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
      displayPagesRef.current.set(index, fitted);
      setSlideSvgs((prev) => {
        const next =
          prev.length === count ? [...prev] : new Array<string>(count).fill("");
        next[index] = fitted;
        return next;
      });
      if (/blob:/.test(fitted)) {
        inliningRef.current.add(index);
        const generation = generationRef.current;
        void inlinePptxBlobImages(fitted)
          .then((inlined) => {
            inliningRef.current.delete(index);
            if (generationRef.current !== generation) return;
            displayPagesRef.current.set(index, inlined);
            pagesRef.current.set(index, inlined);
            setSlideSvgs((prev) => {
              const next =
                prev.length === count
                  ? [...prev]
                  : new Array<string>(count).fill("");
              next[index] = inlined;
              return next;
            });
            persistCache(options?.persistNow === true);
          })
          .catch(() => {
            // @ignore-catch — 单页图片内联失败保留 blob 预览，不阻塞其余页
            inliningRef.current.delete(index);
          });
      } else {
        pagesRef.current.set(index, fitted);
        persistCache(options?.persistNow === true);
      }
      return fitted;
    },
    [persistCache],
  );

  const scheduleSlide = useCallback(
    (index: number) => {
      if (index < 0 || index >= slideCountRef.current) return;
      if (
        pagesRef.current.has(index) ||
        displayPagesRef.current.has(index)
      ) {
        return;
      }
      if (pendingThumbRef.current.has(index)) return;
      pendingThumbRef.current.add(index);
      const cancel = schedulePptxIdle(() => {
        idleCancelsRef.current.delete(cancel);
        pendingThumbRef.current.delete(index);
        if (!ensureSlide(index) && rehydrateRef.current) {
          void rehydrateRef.current()
            .then(() => ensureSlide(index))
            .catch(() => {
              // @ignore-catch — 补齐缺失页失败时保持占位，不中断浏览
            });
        }
      });
      idleCancelsRef.current.add(cancel);
    },
    [ensureSlide],
  );

  useEffect(() => {
    let cancelled = false;
    const generation = (generationRef.current += 1);
    for (const cancel of idleCancelsRef.current) cancel();
    idleCancelsRef.current.clear();
    pendingThumbRef.current.clear();
    pagesRef.current = new Map();
    displayPagesRef.current = new Map();
    inliningRef.current.clear();
    rehydratePromiseRef.current = null;
    presentationRef.current = null;
    renderSlideRef.current = null;
    customGeometryRef.current = new Map();
    rehydrateRef.current = null;
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    slideCountRef.current = 0;
    notesRef.current = [];
    hiddenSlidesRef.current = [];
    commentsRef.current = [];

    setSlideSvgs([]);
    const sameFile = lastFileIdRef.current === file.id;
    const restoreIndex = sameFile ? activeIndexRef.current : 0;
    lastFileIdRef.current = file.id;
    setSlideCount(0);
    setActiveIndex(restoreIndex);
    setSearchOpen(false);
    setSearchQuery("");
    setActiveMatchIndex(-1);
    setNotes([]);
    setHiddenSlides([]);
    setComments([]);
    setCommentsOpen(false);
    setSkipHidden(false);
    setPresenterView(false);
    setStageScale(1);
    setStagePan({ x: 0, y: 0 });
    setNotesOpen(false);
    setError(null);
    setLoading(true);
    if (useOfficeCache) setPreviewState("loading");

    async function load() {
      try {
        // 先查按页缓存（旧版或损坏缓存回源重解析）
        const cached = useOfficeCache ? previewCache[file.id] : undefined;
        if (cached && cached.mtime === file.mtime) {
          const cachedMeta = parsePptxCacheMeta(cached.html, cached.data);
          if (
            cachedMeta &&
            cachedMeta.slideCount > 0 &&
            cachedMeta.pages.some((page) => page !== "")
          ) {
            if (cancelled) return;
            cachedMeta.pages.forEach((svg, index) => {
              if (!svg) return;
              pagesRef.current.set(index, svg);
              displayPagesRef.current.set(index, svg);
            });
            slideCountRef.current = cachedMeta.slideCount;
            notesRef.current = cachedMeta.notes;
            hiddenSlidesRef.current = cachedMeta.hiddenSlides;
            commentsRef.current = cachedMeta.comments;
            setSlideSvgs(cachedMeta.pages);
            setSlideCount(cachedMeta.slideCount);
            setActiveIndex(
              Math.min(restoreIndex, Math.max(0, cachedMeta.slideCount - 1)),
            );
            setNotes(cachedMeta.notes);
            setHiddenSlides(cachedMeta.hiddenSlides);
            setComments(cachedMeta.comments);
            if (cachedMeta.pages.some((page) => page === "")) {
              rehydrateRef.current = async () => {
                if (presentationRef.current) return;
                if (rehydratePromiseRef.current) {
                  await rehydratePromiseRef.current;
                  return;
                }
                const promise = (async () => {
                  const buffer = await loadOfficeFileBytes(
                    file,
                    source,
                    t("office.pptxLoadFailed", "演示文稿加载失败"),
                  );
                  const prepared = preparePptxForPreview(buffer);
                  const pptxViewer = await import("pptx-viewer");
                  const loaded = await pptxViewer.loadPresentation(
                    prepared.buffer,
                  );
                  if (cancelled || generationRef.current !== generation) {
                    loaded.cleanup();
                    return;
                  }
                  customGeometryRef.current = prepared.customGeometry;
                  presentationRef.current = loaded;
                  setPresentationTick((value) => value + 1);
                  renderSlideRef.current = createPptxSlideRenderer(
                    pptxViewer,
                    loaded,
                  );
                })();
                rehydratePromiseRef.current = promise;
                try {
                  await promise;
                } finally {
                  rehydratePromiseRef.current = null;
                }
              };
            }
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
        const slideComments = extractPptxComments(arrayBuffer);
        notesRef.current = slideNotes;
        hiddenSlidesRef.current = slideHidden;
        commentsRef.current = slideComments;

        const doneParse = markStart("doc-purify");
        const prepared = preparePptxForPreview(arrayBuffer);
        const pptxViewer = await import("pptx-viewer");
        const loaded = await pptxViewer.loadPresentation(prepared.buffer);
        doneParse();

        if (cancelled || generationRef.current !== generation) {
          loaded.cleanup();
          return;
        }
        customGeometryRef.current = prepared.customGeometry;
        presentationRef.current = loaded;
        setPresentationTick((value) => value + 1);
        renderSlideRef.current = createPptxSlideRenderer(pptxViewer, loaded);
        const count = loaded.slides.length;
        slideCountRef.current = count;
        setSlideCount(count);
        setNotes(slideNotes);
        setHiddenSlides(slideHidden);
        setComments(slideComments);
        setSlideSvgs(new Array<string>(count).fill(""));
        const safeIndex = Math.min(restoreIndex, Math.max(0, count - 1));
        setActiveIndex(safeIndex);
        // 首屏只渲染当前页；其余页由缩略图视口/搜索/翻页按需渲染
        ensureSlide(safeIndex, { persistNow: true });
        setLoading(false);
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
      generationRef.current += 1;
      for (const cancel of idleCancelsRef.current) cancel();
      idleCancelsRef.current.clear();
      pendingThumbRef.current.clear();
      if (persistTimerRef.current) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      presentationRef.current?.cleanup();
      presentationRef.current = null;
      renderSlideRef.current = null;
      rehydrateRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.mtime, source]);

  /** 当前页按需渲染（缓存命中缺页时懒补齐） */
  useEffect(() => {
    if (loading || slideCount === 0) return;
    if (ensureSlide(activeIndex, { persistNow: true })) return;
    if (
      pagesRef.current.has(activeIndex) ||
      displayPagesRef.current.has(activeIndex)
    ) {
      return;
    }
    const rehydrate = rehydrateRef.current;
    if (!rehydrate) return;
    let cancelledLocal = false;
    void rehydrate()
      .then(() => {
        if (!cancelledLocal) ensureSlide(activeIndex, { persistNow: true });
      })
      .catch(() => {
        // @ignore-catch — 缺失页补齐失败时保留当前占位，不影响其他已缓存页
      });
    return () => {
      cancelledLocal = true;
    };
  }, [activeIndex, ensureSlide, loading, slideCount]);

  /** 缩略图进入视口后通过空闲调度按需渲染 */
  useEffect(() => {
    if (loading || slideCount === 0) return;
    if (typeof IntersectionObserver === "undefined") return;
    const root = thumbsRef.current;
    if (!root) return;
    const nodes = Array.from(
      root.querySelectorAll<HTMLElement>("[data-slide-thumb]"),
    );
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          const index = Number(entry.target.getAttribute("data-slide-thumb"));
          scheduleSlide(index);
        }
      },
      { root, rootMargin: "120px 0px" },
    );
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [loading, scheduleSlide, slideCount]);

  /** 搜索时补齐所有页文本（仍在空闲调度中分片渲染，避免搜索漏页） */
  useEffect(() => {
    if (loading || !searchQuery.trim() || slideCount === 0) return;
    for (let index = 0; index < slideCount; index += 1) {
      scheduleSlide(index);
    }
  }, [loading, scheduleSlide, searchQuery, slideCount]);

  const slideTexts = useMemo(
    () => (slideCount > 0 ? extractSlideTexts(slideSvgs) : []),
    [slideCount, slideSvgs],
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

  const adjustStageScale = useCallback((delta: number) => {
    setStageScale((prev) => {
      const next = Math.min(3, Math.max(1, Math.round((prev + delta) * 100) / 100));
      if (next <= 1) setStagePan({ x: 0, y: 0 });
      return next;
    });
  }, []);

  /** 放映态舞台拖拽平移 */
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = stageDragRef.current;
      if (!drag) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 3) drag.moved = true;
      if (drag.moved) setStagePan({ x: drag.panX + dx, y: drag.panY + dy });
    };
    const onUp = () => {
      const drag = stageDragRef.current;
      if (!drag) return;
      stageDragRef.current = null;
      if (drag.moved) {
        stageDragMovedRef.current = true;
        window.setTimeout(() => {
          stageDragMovedRef.current = false;
        }, 0);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  useEffect(() => {
    setStagePan({ x: 0, y: 0 });
  }, [activeIndex]);

  /** 上报当前幻灯片锚点（供右侧 AI 助手附带文件上下文） */
  useEffect(() => {
    if (slideCount <= 0) return;
    if (useOfficeStore.getState().selectedFile?.id !== file.id) return;
    setPreviewAnchor({
      kind: "pptx",
      slideIndex: activeIndex,
      slideCount,
    });
  }, [activeIndex, slideCount, file.id, setPreviewAnchor]);

  /** 消费 AI 回答定位 chip 写入的待跳转幻灯片（仅执行一次） */
  useEffect(() => {
    const pending = pendingFocusAnchor;
    if (
      !pending ||
      pending.fileId !== file.id ||
      pending.target.kind !== "pptx"
    ) {
      return;
    }
    if (slideCount <= 0) return;
    const index = Math.min(
      slideCount - 1,
      Math.max(0, pending.target.slideIndex),
    );
    setActiveIndex(index);
    setActiveMatchIndex(-1);
    setFocusHighlightTick((value) => value + 1);
    clearPendingFocusAnchor();
  }, [pendingFocusAnchor, file.id, slideCount, clearPendingFocusAnchor]);

  /** AI 定位/修改后短暂高亮当前幻灯片 */
  useEffect(() => {
    if (focusHighlightTick === 0) return;
    const slideEl = rootRef.current?.querySelector<HTMLElement>(
      '[data-testid="pptx-slide"]',
    );
    highlightOfficeFocusElement(slideEl);
  }, [focusHighlightTick, activeIndex, presentationTick]);

  /** 同步浏览器全屏状态（Esc 退出全屏同样走 fullscreenchange） */
  useEffect(() => {
    const onFullscreenChange = () => {
      const nextPresenting = document.fullscreenElement === rootRef.current;
      setPresenting(nextPresenting);
      if (!nextPresenting) {
        setPresenterView(false);
        setStageScale(1);
        setStagePan({ x: 0, y: 0 });
      }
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
      if (presenting && e.key === "Escape") {
        e.preventDefault();
        void exitFullscreen();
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
  }, [
    exitFullscreen,
    firstSlideIndex,
    goStep,
    goToSlide,
    lastSlideIndex,
    presenting,
    slideCount,
  ]);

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

  /** 当前页可编辑文本形状（来自 pptx-viewer 结构模型；shapeIndex 对应 /slide[N]/shape[M]） */
  const currentTextShapes = useMemo(() => {
    const presentation = presentationRef.current;
    const slide = presentation?.slides?.[activeIndex];
    if (!presentation || !slide || !Array.isArray(slide.elements)) return [];
    const shapes: Array<{
      shapeIndex: number;
      text: string;
      bounds: { x: number; y: number; width: number; height: number };
    }> = [];
    let shapeIndex = 0;
    for (const element of slide.elements) {
      if (element.type !== "shape" && element.type !== "text") continue;
      shapeIndex += 1;
      const text = element.text?.paragraphs
        ? element.text.paragraphs
            .map((paragraph) =>
              (paragraph.runs ?? []).map((run) => run.text ?? "").join(""),
            )
            .join("\n")
        : "";
      if (!text.trim() || !element.bounds) continue;
      shapes.push({
        shapeIndex,
        text,
        bounds: element.bounds,
      });
    }
    return shapes;
  }, [activeIndex, slideCount, presentationTick]);

  const currentSlide = useMemo(() => {
    const raw = slideSvgs[activeIndex] ?? "";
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
    slideSvgs,
    activeIndex,
    searchQuery,
    searchOptions,
    matchCountBySlide,
    activeOccurrenceOnSlide,
  ]);

  const nextPreviewIndex = useMemo(() => {
    if (slideCount === 0) return null;
    const next = resolveStepIndex(activeIndex, 1, skipHidden);
    return next !== activeIndex ? next : null;
  }, [activeIndex, resolveStepIndex, skipHidden, slideCount]);
  const presenterNextSlide =
    nextPreviewIndex !== null ? (slideSvgs[nextPreviewIndex] ?? "") : "";

  /** 演讲者视图打开时按需渲染下一页预览 */
  useEffect(() => {
    if (!presenting || !presenterView || nextPreviewIndex === null) return;
    if (ensureSlide(nextPreviewIndex)) return;
    if (
      pagesRef.current.has(nextPreviewIndex) ||
      displayPagesRef.current.has(nextPreviewIndex)
    ) {
      return;
    }
    const rehydrate = rehydrateRef.current;
    if (!rehydrate) return;
    let cancelledLocal = false;
    void rehydrate()
      .then(() => {
        if (!cancelledLocal) ensureSlide(nextPreviewIndex);
      })
      .catch(() => {
        // @ignore-catch — 下一页预览补齐失败时显示占位，不影响放映
      });
    return () => {
      cancelledLocal = true;
    };
  }, [ensureSlide, nextPreviewIndex, presenting, presenterView]);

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

  if (error || slideCount === 0) {
    return (
      <div className="flex items-center justify-center h-full text-gray-400 px-4 text-center">
        {error ??
          (slideCount === 0
            ? t(
                "office.pptxNoSlides",
                "该演示文稿不包含幻灯片（文件可能为空或已损坏）",
              )
            : t("office.pptxRenderFailed", "无法渲染演示文稿"))}
      </div>
    );
  }

  const currentNote = notes[activeIndex] ?? "";
  const isOfficePreview = selectedFile?.id === file.id;
  const slideExcerptText = (() => {
    const noteText = currentNote.trim();
    const svgText = (slideTexts[activeIndex] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const source = noteText || svgText;
    return source
      ? truncateOfficeExcerpt(source, OFFICE_CONTEXT_PPT_EXCERPT_MAX)
      : undefined;
  })();
  const handleToggleInlineEdit = async () => {
    if (!isOfficePreview || presenting) return;
    if (!presentationRef.current && rehydrateRef.current) {
      try {
        await rehydrateRef.current();
      } catch {
        // @ignore-catch — 重新加载失败时下方如实提示，不进入编辑态
      }
    }
    if (!presentationRef.current) {
      setInlineEditError(
        t("office.pptxInlineEditUnavailable", "当前演示文稿尚未加载可编辑结构，请重试"),
      );
      return;
    }
    setInlineEditError(null);
    setEditingShape(null);
    setPresentationTick((value) => value + 1);
    setInlineEditOpen((value) => !value);
  };

  const commitPptxInlineEdit = async () => {
    const editing = editingShape;
    if (!editing || editing.busy) return;
    setEditingShape((prev) =>
      prev ? { ...prev, busy: true, error: undefined } : prev,
    );
    const result = await applyInlineOfficeEdit(file, {
      op: "set",
      path: `/slide[${activeIndex + 1}]/shape[${editing.shapeIndex}]`,
      props: { text: editing.text },
    });
    if (!result.ok) {
      setEditingShape((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              error: result.error ?? t("office.pptxInlineEditFailed", "形状文本编辑失败"),
            }
          : prev,
      );
      return;
    }
    setEditingShape(null);
    setInlineEditOpen(false);
  };

  const handleAskAiSlide = () => {
    if (!isOfficePreview) return;
    const ref = contextRefFromFile(
      file,
      { kind: "pptx", slideIndex: activeIndex, slideCount },
      { source: "selection", excerpt: slideExcerptText },
    );
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(
      t("office.pptxAskAiSlidePrompt", "请帮我总结第 {{page}} 页的内容：", {
        page: activeIndex + 1,
      }),
    );
  };
  const handleEditAiSlide = () => {
    if (!isOfficePreview) return;
    const ref = contextRefFromFile(
      file,
      { kind: "pptx", slideIndex: activeIndex, slideCount },
      { source: "selection", excerpt: slideExcerptText },
    );
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(
      t(
        "office.pptxEditSlidePrompt",
        "请按我的要求修改第 {{page}} 页：",
        { page: activeIndex + 1 },
      ),
    );
  };
  const hasNotes = notes.some((note) => note.trim().length > 0);
  const currentComments = comments[activeIndex] ?? [];
  const hasComments = comments.some((slideComments) => slideComments.length > 0);
  const canGoPrev = resolveStepIndex(activeIndex, -1, skipHidden) !== activeIndex;
  const canGoNext = resolveStepIndex(activeIndex, 1, skipHidden) !== activeIndex;
  const stageTransform =
    presenting &&
    (stageScale !== 1 || stagePan.x !== 0 || stagePan.y !== 0)
      ? `translate(${stagePan.x}px, ${stagePan.y}px) scale(${stageScale})`
      : undefined;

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
            {isOfficePreview && (
              <button
                type="button"
                data-testid="pptx-toggle-inline-edit"
                onClick={() => void handleToggleInlineEdit()}
                aria-pressed={inlineEditOpen}
                title={t(
                  "office.pptxInlineEditHint",
                  "点击后选择幻灯片中的文本形状进行页内编辑",
                )}
                className={`rounded border px-1.5 py-0.5 transition-colors ${
                  inlineEditOpen
                    ? "border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "border-gray-200 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
                }`}
              >
                {t("office.pptxInlineEdit", "编辑文字")}
              </button>
            )}
            {isOfficePreview && (
              <button
                type="button"
                data-testid="pptx-ask-ai-slide"
                onClick={handleAskAiSlide}
                disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
                title={
                  composerRefs.length >= OFFICE_CONTEXT_MAX_REFS
                    ? t("office.contextRefLimit", "单条消息最多引用 5 个文件")
                    : t("office.pptxAskAiSlide", "询问 AI 关于本页")
                }
                className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] text-blue-600 transition-colors hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300"
              >
                {t("office.pptxAskAiSlide", "询问 AI 关于本页")}
              </button>
            )}
            {isOfficePreview && (
              <button
                type="button"
                data-testid="pptx-ask-ai-edit"
                onClick={handleEditAiSlide}
                disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
                title={t("office.pptxEditSlide", "让 AI 修改本页")}
                className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-600 transition-colors hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300"
              >
                {t("office.pptxEditSlide", "让 AI 修改本页")}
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
            {hasComments && (
              <button
                type="button"
                data-testid="pptx-comments-toggle"
                aria-pressed={commentsOpen}
                onClick={() => setCommentsOpen((value) => !value)}
                className={`rounded border px-1.5 py-0.5 transition-colors ${
                  commentsOpen
                    ? "border-sky-500 bg-sky-50 text-sky-600 dark:bg-sky-900/30 dark:text-sky-300"
                    : "border-gray-200 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
                }`}
              >
                {t("office.pptxComments", "批注")}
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
            ref={thumbsRef}
            aria-label={t("office.pptxThumbs", "幻灯片缩略图")}
            className="hidden w-[148px] shrink-0 space-y-2 overflow-y-auto border-r border-gray-200 bg-gray-50 p-2 md:block dark:border-gray-700 dark:bg-gray-950 office-preview-scroll"
          >
            {Array.from({ length: slideCount }, (_, i) => {
              const svgStr = slideSvgs[i] ?? "";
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
                  {(comments[i]?.length ?? 0) > 0 && (
                    <span
                      data-testid={`pptx-thumb-comments-${i}`}
                      title={t("office.pptxComments", "批注")}
                      className="absolute bottom-1 right-1 rounded bg-sky-500 px-1 text-[10px] font-medium text-white"
                    >
                      {comments[i]!.length}
                    </span>
                  )}
                  {svgStr ? (
                    <span
                      className="block [&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
                      dangerouslySetInnerHTML={{ __html: svgStr }}
                    />
                  ) : (
                    <span
                      data-testid={`pptx-thumb-placeholder-${i}`}
                      className="flex aspect-video w-full items-center justify-center bg-gray-50 text-[10px] text-gray-300"
                    >
                      {t("common.loading", "加载中...")}
                    </span>
                  )}
                </button>
              );
            })}
          </aside>
        )}

        {/* 主舞台 */}
        <section className="relative flex flex-1 min-w-0 flex-col min-h-0">
          {inlineEditError && (
            <div
              role="alert"
              data-testid="pptx-inline-edit-error"
              className="shrink-0 border-b border-red-200 bg-red-50 px-3 py-1 text-[11px] text-red-600 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300"
            >
              {inlineEditError}
            </div>
          )}
          <div
            ref={stageRef}
            tabIndex={0}
            data-testid="pptx-stage"
            onClick={(event) => {
              const anchor = (event.target as HTMLElement | null)?.closest?.(
                "a",
              );
              if (anchor) {
                const href = anchor.getAttribute("href") ?? "";
                const jump = /^#pptx-slide-(\d+)$/.exec(href);
                if (jump) {
                  event.preventDefault();
                  event.stopPropagation();
                  goToSlide(Number(jump[1]));
                  return;
                }
                // 外部超链接新标签打开，不触发翻页、也不让当前应用页面跳离预览
                if (/^(?:https?:|mailto:|tel:)/i.test(href)) {
                  event.preventDefault();
                  event.stopPropagation();
                  window.open(href, "_blank", "noopener,noreferrer");
                  return;
                }
                if (href.startsWith("#")) {
                  event.preventDefault();
                  event.stopPropagation();
                }
                return;
              }
              // 放映态点击舞台翻到下一页（与幻灯片放映习惯一致）；拖拽平移后不触发翻页
              if (stageDragMovedRef.current) {
                stageDragMovedRef.current = false;
                return;
              }
              if (presenting) goStep(1);
            }}
            onWheel={(event) => {
              if (!presenting || (!event.ctrlKey && !event.metaKey)) return;
              adjustStageScale(event.deltaY < 0 ? 0.25 : -0.25);
            }}
            onMouseDown={(event) => {
              if (!presenting || stageScale <= 1) return;
              event.preventDefault();
              stageDragRef.current = {
                startX: event.clientX,
                startY: event.clientY,
                panX: stagePan.x,
                panY: stagePan.y,
                moved: false,
              };
            }}
            className={`flex flex-1 min-h-0 items-center justify-center overflow-auto outline-none office-preview-scroll ${
              presenting
                ? `cursor-pointer p-2 md:p-4 ${stageScale > 1 ? "cursor-grab active:cursor-grabbing" : ""}`
                : "p-4 md:p-8"
            }`}
          >
            {currentSlide ? (
              <div
                className={`relative w-full overflow-hidden bg-white shadow-lg ${
                  presenting
                    ? "max-w-[min(100%,1600px)] rounded-none"
                    : "max-w-[960px] rounded-md"
                }`}
                style={
                  presenting
                    ? {
                        transform: stageTransform,
                        transformOrigin: "center center",
                        fontSynthesis: "weight style",
                        transition: stageDragRef.current
                          ? undefined
                          : "transform 120ms ease-out",
                      }
                    : { zoom: zoom / 100, fontSynthesis: "weight style" }
                }
                data-testid="pptx-slide"
                data-zoom={presenting ? 100 : zoom}
                data-stage-scale={presenting ? stageScale : undefined}
              >
                <div
                  className="[&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
                  dangerouslySetInnerHTML={{ __html: currentSlide }}
                />
                {inlineEditOpen &&
                  isOfficePreview &&
                  !presenting &&
                  presentationRef.current &&
                  currentTextShapes.map((shape) => {
                    const slideSize = presentationRef.current?.slideSize ?? {
                      width: 720,
                      height: 405,
                    };
                    const left = `${(shape.bounds.x / Math.max(1, slideSize.width)) * 100}%`;
                    const top = `${(shape.bounds.y / Math.max(1, slideSize.height)) * 100}%`;
                    const width = `${(Math.max(shape.bounds.width, 24) / Math.max(1, slideSize.width)) * 100}%`;
                    const height = `${(Math.max(shape.bounds.height, 20) / Math.max(1, slideSize.height)) * 100}%`;
                    const isEditing =
                      editingShape?.shapeIndex === shape.shapeIndex;
                    if (isEditing) {
                      return (
                        <div
                          key={shape.shapeIndex}
                          data-testid={`pptx-inline-editor-${shape.shapeIndex}`}
                          className="absolute z-30 flex flex-col gap-1 rounded border border-blue-500 bg-white p-1 shadow-lg dark:bg-neutral-900"
                          style={{ left, top, width, height }}
                          onMouseDown={(event) => event.stopPropagation()}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <textarea
                            data-testid="pptx-inline-editor-input"
                            autoFocus
                            value={editingShape.text}
                            disabled={editingShape.busy}
                            aria-label={t("office.pptxInlineEdit", "编辑文字")}
                            onChange={(event) =>
                              setEditingShape((prev) =>
                                prev
                                  ? { ...prev, text: event.target.value }
                                  : prev,
                              )
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                event.preventDefault();
                                setEditingShape(null);
                              } else if (
                                event.key === "Enter" &&
                                !event.shiftKey
                              ) {
                                event.preventDefault();
                                void commitPptxInlineEdit();
                              }
                            }}
                            className="min-h-[32px] w-full flex-1 resize-none rounded border border-gray-300 px-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
                          />
                          <div className="flex shrink-0 items-center gap-1 text-[10px]">
                            <button
                              type="button"
                              data-testid="pptx-inline-editor-save"
                              disabled={editingShape.busy}
                              onClick={() => void commitPptxInlineEdit()}
                              className="rounded bg-blue-600 px-1.5 py-0.5 text-white hover:bg-blue-700 disabled:opacity-40"
                            >
                              {t("office.pptxInlineEditSave", "应用修改")}
                            </button>
                            <button
                              type="button"
                              data-testid="pptx-inline-editor-cancel"
                              disabled={editingShape.busy}
                              onClick={() => setEditingShape(null)}
                              className="rounded border border-gray-300 px-1.5 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
                            >
                              {t("common.cancel", "取消")}
                            </button>
                          </div>
                          {editingShape.error && (
                            <div
                              role="alert"
                              data-testid="pptx-inline-editor-error"
                              className="text-[10px] text-red-600 dark:text-red-400"
                            >
                              {editingShape.error}
                            </div>
                          )}
                        </div>
                      );
                    }
                    return (
                      <button
                        key={shape.shapeIndex}
                        type="button"
                        data-testid={`pptx-shape-${shape.shapeIndex}`}
                        title={t(
                          "office.pptxInlineEditShape",
                          "双击编辑该文本形状",
                        )}
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          setEditingShape({
                            shapeIndex: shape.shapeIndex,
                            text: shape.text,
                            busy: false,
                          });
                        }}
                        onClick={(event) => event.stopPropagation()}
                        className="absolute z-10 cursor-text border border-transparent bg-transparent hover:border-blue-400 hover:bg-blue-50/20"
                        style={{ left, top, width, height }}
                      />
                    );
                  })}
              </div>
            ) : (
              <div
                className={`flex aspect-video w-full max-w-[960px] items-center justify-center rounded-md bg-white text-sm text-gray-400 shadow-lg`}
                style={
                  presenting
                    ? {
                        transform: stageTransform,
                        transformOrigin: "center center",
                      }
                    : { zoom: zoom / 100 }
                }
                data-testid="pptx-slide"
                data-zoom={presenting ? 100 : zoom}
                data-stage-scale={presenting ? stageScale : undefined}
              >
                {t("common.loading", "加载中...")}
              </div>
            )}
          </div>

          {/* 演讲者视图：当前页 + 备注 + 下一页预览 */}
          {presenting && presenterView && (
            <aside
              data-testid="pptx-presenter-view"
              aria-label={t("office.pptxPresenterView", "演讲者视图")}
              className="absolute right-4 top-4 z-30 w-64 max-h-[calc(100%-2rem)] overflow-auto rounded-lg border border-white/15 bg-black/85 p-3 text-xs text-white shadow-2xl backdrop-blur"
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="font-medium">
                  {t("office.pptxPresenterView", "演讲者视图")}
                </span>
                <span className="text-gray-300">
                  {activeIndex + 1} / {slideCount}
                </span>
              </div>
              <div className="mb-2">
                <div className="mb-1 text-[10px] text-gray-400">
                  {t("office.pptxCurrentSlide", "当前页")}
                </div>
                <div
                  data-testid="pptx-presenter-current"
                  className="overflow-hidden rounded bg-white [&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
                  dangerouslySetInnerHTML={{ __html: currentSlide }}
                />
              </div>
              <div className="mb-2">
                <div className="mb-1 text-[10px] text-gray-400">
                  {t("office.pptxPresenterNotes", "备注")}
                </div>
                <div
                  data-testid="pptx-presenter-notes"
                  className="max-h-24 overflow-auto whitespace-pre-wrap rounded bg-white/10 p-1.5 text-gray-100"
                >
                  {currentNote || t("office.pptxNoNotes", "本页无备注")}
                </div>
              </div>
              <div>
                <div className="mb-1 text-[10px] text-gray-400">
                  {t("office.pptxNextSlide", "下一页预览")}
                </div>
                {nextPreviewIndex === null ? (
                  <div
                    data-testid="pptx-presenter-next-empty"
                    className="rounded bg-white/10 p-3 text-center text-gray-400"
                  >
                    {t("office.pptxLastSlide", "已是最后一页")}
                  </div>
                ) : presenterNextSlide ? (
                  <div
                    data-testid="pptx-presenter-next"
                    className="overflow-hidden rounded bg-white [&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
                    dangerouslySetInnerHTML={{ __html: presenterNextSlide }}
                  />
                ) : (
                  <div
                    data-testid="pptx-presenter-next-empty"
                    className="rounded bg-white/10 p-3 text-center text-gray-400"
                  >
                    {t("common.loading", "加载中...")}
                  </div>
                )}
              </div>
            </aside>
          )}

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

          {/* 幻灯片批注（只读；全屏放映时隐藏） */}
          {!presenting && commentsOpen && (
            <aside
              data-testid="pptx-comments"
              aria-label={t("office.pptxComments", "批注")}
              className="office-preview-scroll max-h-40 shrink-0 overflow-auto border-t border-gray-200 bg-sky-50/60 px-4 py-2 dark:border-gray-700 dark:bg-neutral-950"
            >
              {currentComments.length > 0 ? (
                <div className="space-y-1.5">
                  {currentComments.map((comment, index) => (
                    <div
                      key={index}
                      data-testid="pptx-comment"
                      className="text-xs leading-relaxed text-gray-700 dark:text-gray-300"
                    >
                      {(comment.author || comment.date) && (
                        <div className="mb-0.5 flex items-center gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                          {comment.author && (
                            <span className="font-medium">{comment.author}</span>
                          )}
                          {comment.date && (
                            <span>{formatCommentTime(comment.date)}</span>
                          )}
                        </div>
                      )}
                      <p className="whitespace-pre-wrap">{comment.text}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-gray-400">
                  {t("office.pptxNoComments", "本页无批注")}
                </p>
              )}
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
              <>
                <div
                  data-testid="pptx-stage-zoom-controls"
                  className="flex items-center gap-1"
                >
                  <button
                    type="button"
                    data-testid="pptx-stage-zoom-out"
                    onClick={() => adjustStageScale(-0.25)}
                    disabled={stageScale <= 1}
                    aria-label={t("office.pptxZoomOut", "缩小")}
                    className="rounded border border-white/30 px-1.5 py-1 hover:bg-white/10 disabled:opacity-40"
                  >
                    −
                  </button>
                  <span
                    data-testid="pptx-stage-zoom-value"
                    className="min-w-[38px] text-center"
                  >
                    {Math.round(stageScale * 100)}%
                  </span>
                  <button
                    type="button"
                    data-testid="pptx-stage-zoom-in"
                    onClick={() => adjustStageScale(0.25)}
                    disabled={stageScale >= 3}
                    aria-label={t("office.pptxZoomIn", "放大")}
                    className="rounded border border-white/30 px-1.5 py-1 hover:bg-white/10 disabled:opacity-40"
                  >
                    +
                  </button>
                  <button
                    type="button"
                    data-testid="pptx-stage-zoom-reset"
                    onClick={() => {
                      setStageScale(1);
                      setStagePan({ x: 0, y: 0 });
                    }}
                    disabled={
                      stageScale === 1 && stagePan.x === 0 && stagePan.y === 0
                    }
                    aria-label={t("office.pptxZoomReset", "重置缩放")}
                    className="rounded border border-white/30 px-1.5 py-1 hover:bg-white/10 disabled:opacity-40"
                  >
                    1:1
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="pptx-presenter-toggle"
                  aria-pressed={presenterView}
                  onClick={() => setPresenterView((value) => !value)}
                  className={`rounded border px-2 py-1 ${
                    presenterView
                      ? "border-blue-400 bg-blue-500/30"
                      : "border-white/30 hover:bg-white/10"
                  }`}
                >
                  {t("office.pptxPresenterView", "演讲者视图")}
                </button>
                <button
                  type="button"
                  data-testid="pptx-exit-fullscreen"
                  onClick={() => void exitFullscreen()}
                  aria-label={t("office.pptxExitFullscreen", "退出全屏")}
                  className="rounded border border-white/30 px-2 py-1 hover:bg-white/10"
                >
                  {t("office.pptxExitFullscreen", "退出全屏")}
                </button>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
