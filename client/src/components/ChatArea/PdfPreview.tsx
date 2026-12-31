/**
 * PdfPreview — 客户端 PDF 预览（对标 dsh / deepseek-harness）
 *
 * 通过 /api/file/stream 获取二进制，前端用 pdfjs-dist 逐页渲染到 canvas：
 * - Fit width 基准随容器 resize 重算；contentZoom（100 = 适应宽度）按比例放大页面，
 *   并按 devicePixelRatio 重新栅格化，缩放后保持清晰；
 * - 懒渲染：仅当页面进入视口附近时绘制，长文档不一次性占满内存；
 * - 纸张背景 / 阴影 / 12px 页间距 / 页数计数 / 加载与错误重试态。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { PDFDocumentProxy, PDFWorker as PdfJsWorker } from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker";
import { http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import { usePreviewFindShortcut } from "../../hooks/usePreviewFindShortcut";
import type { FilePreview } from "../../types";
import {
  applySearchHighlights,
  collectPdfSearchHits,
  hasValidSearchPattern,
  type PdfSearchHit,
  type SearchMatchOptions,
} from "./pdfSearch";
import SearchOptionToggles, {
  DEFAULT_SEARCH_MATCH_OPTIONS,
  type SearchMatchOptionsState,
} from "./SearchOptionToggles";
import {
  flattenPdfOutline,
  pickActivePdfOutlineId,
  resolvePdfOutlineDestPage,
  type PdfOutlineItem,
  type PdfOutlineNode,
} from "./pdfOutline";

import { computeWheelZoom } from "./previewZoomWheel";
import { computeAnchoredScroll, type ZoomAnchor } from "./previewZoomAnchor";
import { useOfficeStore } from "../../stores/officeStore";
import {
  contextRefFromFile,
  OFFICE_CONTEXT_MAX_REFS,
} from "../views/office/officeContext";
import { fillOfficeChatInput } from "../views/office/officeChatInput";
import { applyInlineOfficeEdit } from "../views/office/officeInlineEdit";
import { highlightOfficeFocusElement } from "../views/office/officeFocusHighlight";

type PdfInlineTool =
  | "text"
  | "stamp"
  | "annotation"
  | "highlight"
  | "image";

interface PdfInlineTextEdit {
  page: number;
  xPt: number;
  yPt: number;
  leftPct: number;
  topPct: number;
  tool: PdfInlineTool;
  text: string;
  busy: boolean;
  error?: string;
}

interface PdfPreviewProps {
  file: FilePreview;
  /** 缩放百分比（100 = 适应宽度；由办公模块工具栏传入，聊天面板默认 100） */
  contentZoom?: number;
  /** Ctrl/Cmd + 滚轮缩放回调（办公模块工具栏缩放；缺省不拦截滚轮） */
  onZoomChange?: (zoom: number) => void;
  /** 共享草稿相对路径（办公模块有活动 PDF 草稿时读取草稿预览） */
  draftRelativePath?: string;
  /** 草稿 revision：变化时原地重载草稿并尽量保留当前页 */
  draftRevision?: number;
}

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; doc: PDFDocumentProxy }
  | { kind: "load-error"; message: string };

/** 页面渲染宽度下限（窄面板下仍保证可读） */
const MIN_PAGE_WIDTH = 240;
/** 容器左右内边距总和（与 p-3 的 12px×2 对齐） */
const PAGE_INSET = 24;
/** 单页画布像素上限（对齐 dsh：超高缩放/高分屏下降低栅格倍率，避免位图内存失控） */
export const PDF_MAX_RASTER_PIXELS = 16_777_216;

/**
 * 计算 PDF 页面的栅格倍率（cssScale × DPR，DPR 上限 2），并受 16M 像素上限约束。
 */
export function computePdfRasterScale(
  unscaledWidth: number,
  unscaledHeight: number,
  cssScale: number,
  devicePixelRatio: number,
): number {
  const safeCssScale = Number.isFinite(cssScale) && cssScale > 0 ? cssScale : 1;
  const dpr = Math.min(Math.max(devicePixelRatio || 1, 1), 2);
  const desired = safeCssScale * dpr;
  const area = Math.max(unscaledWidth * unscaledHeight, 1);
  const maxScale = Math.sqrt(PDF_MAX_RASTER_PIXELS / area);
  return Math.min(desired, maxScale);
}

/** 计算 PDF 页面渲染宽度：容器可用宽度 × 缩放比例，且不低于下限 */
export function computePdfPageWidth(
  containerWidth: number,
  contentZoom: number,
): number {
  const available = Math.max(containerWidth || 640, 320) - PAGE_INSET;
  const base = Math.max(MIN_PAGE_WIDTH, available);
  const zoom =
    Number.isFinite(contentZoom) && contentZoom > 0 ? contentZoom : 100;
  return Math.max(60, Math.round(base * (zoom / 100)));
}

export type PdfLoadFailureKind = "password" | "invalid" | "other";

/** 归类 PDF 加载失败：加密 / 非法格式 / 其他 */
export function classifyPdfLoadError(err: unknown): PdfLoadFailureKind {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name ?? "")
      : "";
  if (name === "PasswordException") return "password";
  if (name === "InvalidPDFException") return "invalid";
  return "other";
}

/**
 * 解析页码输入：仅接受正整数（超出总页数时夹取到末页），非法输入返回 null。
 */
export function parsePdfPageInput(
  raw: string,
  totalPages: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.min(Math.max(1, totalPages), value);
}

export interface PdfPageRect {
  page: number;
  top: number;
  bottom: number;
}

/**
 * 根据滚动视口中心点判定当前页：优先命中覆盖中心点的页，否则取纵向距离最近的一页。
 * rects 为空（尚未渲染出页面）时回退第 1 页。
 */
export function pickCurrentPdfPage(
  rects: readonly PdfPageRect[],
  viewportCenter: number,
): number {
  if (rects.length === 0) return 1;
  const containing = rects.find(
    (rect) => rect.top <= viewportCenter && rect.bottom >= viewportCenter,
  );
  if (containing) return containing.page;
  let nearest = rects[0]!;
  let minDistance = Math.abs(
    (nearest.top + nearest.bottom) / 2 - viewportCenter,
  );
  for (const rect of rects.slice(1)) {
    const distance = Math.abs((rect.top + rect.bottom) / 2 - viewportCenter);
    if (distance < minDistance) {
      nearest = rect;
      minDistance = distance;
    }
  }
  return nearest.page;
}

export default function PdfPreview({
  file,
  contentZoom = 100,
  onZoomChange,
  draftRelativePath,
  draftRevision,
}: PdfPreviewProps) {
  const { t } = useTranslation();
  const selectedFile = useOfficeStore((state) => state.selectedFile);
  const fileList = useOfficeStore((state) => state.fileList);
  const imageSuggestions = useMemo(
    () =>
      fileList
        .map((item) => item.path ?? item.name)
        .filter((item) => /\.(?:png|jpe?g)$/i.test(item.toLowerCase())),
    [fileList],
  );
  const composerRefs = useOfficeStore((state) => state.composerRefs);
  const setPreviewAnchor = useOfficeStore((state) => state.setPreviewAnchor);
  const pendingFocusAnchor = useOfficeStore((state) => state.pendingFocusAnchor);
  const clearPendingFocusAnchor = useOfficeStore(
    (state) => state.clearPendingFocusAnchor,
  );
  const addComposerContextRef = useOfficeStore(
    (state) => state.addComposerContextRef,
  );
  const isOfficePreview = Boolean(
    selectedFile &&
      ((selectedFile.path && selectedFile.path === file.path) ||
        selectedFile.id === file.name),
  );
  const [pdfSelectedText, setPdfSelectedText] = useState("");
  const [pdfRegionAnchor, setPdfRegionAnchor] = useState<{
    page: number;
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const pendingZoomAnchorRef = useRef<ZoomAnchor | null>(null);
  const previousZoomRef = useRef(contentZoom);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [containerWidth, setContainerWidth] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const loadedPathRef = useRef<string | null>(null);
  const pendingRestorePageRef = useRef<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  usePreviewFindShortcut(state.kind === "ready", searchInputRef, () =>
    setSearchOpen(true),
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [searchMatches, setSearchMatches] = useState<PdfSearchHit[]>([]);
  const [activeMatch, setActiveMatch] = useState(-1);
  const [searching, setSearching] = useState(false);
  const [outline, setOutline] = useState<PdfOutlineItem[]>([]);
  const [outlinePages, setOutlinePages] = useState<Record<string, number>>({});
  const [pageInput, setPageInput] = useState("1");
  const [pdfTextEdit, setPdfTextEdit] = useState<PdfInlineTextEdit | null>(
    null,
  );
  const [pdfFocusHighlightPage, setPdfFocusHighlightPage] = useState<
    number | null
  >(null);
  const [pdfInlineTool, setPdfInlineTool] = useState<PdfInlineTool>("text");
  const [pdfInlineError, setPdfInlineError] = useState<string | null>(null);
  const highlightModeRef = useRef(false);
  highlightModeRef.current = pdfInlineTool === "highlight";

  /** 当前页变化时同步页码输入框（滚动翻页/大纲/搜索跳转均可保持一致） */
  useEffect(() => {
    setPageInput(String(currentPage));
  }, [currentPage]);

  const retry = useCallback(() => setReloadTick((v) => v + 1), []);

  useEffect(() => {
    let cancelled = false;
    let nativeWorker: Worker | null = null;
    let pdfWorker: PdfJsWorker | null = null;
    docRef.current = null;
    const isSameDocumentReload = loadedPathRef.current === file.path;
    const restorePage = isSameDocumentReload ? currentPageRef.current : 1;
    setState({ kind: "loading" });
    if (!isSameDocumentReload) setCurrentPage(1);
    setSearchMatches([]);
    setActiveMatch(-1);
    setSearching(false);
    setOutline([]);
    setOutlinePages({});
    setPdfTextEdit(null);

    const releaseWorker = () => {
      if (pdfWorker) {
        pdfWorker.destroy();
        pdfWorker = null;
      }
      if (nativeWorker) {
        nativeWorker.terminate();
        nativeWorker = null;
      }
    };

    async function load() {
      try {
        const blobRes = await http.get<Blob>(
          draftRelativePath
            ? `/v1/doc/download?file=${encodeURIComponent(draftRelativePath)}`
            : `/api/file/stream?path=${encodeURIComponent(file.path)}`,
          { responseType: "blob" },
        );
        if (blobRes.ok === false) {
          throw new Error(
            blobRes.error?.message || t("chat.fileLoadFailed", "文件加载失败"),
          );
        }
        const data = new Uint8Array(await (blobRes.data as Blob).arrayBuffer());
        if (cancelled) return;

        const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
        if (cancelled) return;

        // 使用 Vite 管理的 worker 实例（?worker）并显式交给 PDFWorker：
        // 不再让 pdfjs 通过字符串 URL 自行 new Worker / 动态 import fake worker，
        // 避免 dev 环境下 raw worker URL 注入 ?import 导致预览加载失败。
        nativeWorker = new PdfWorker();
        // pdfjs 类型声明把构造参数 port 误标为 null；运行时支持传入 Worker 实例
        pdfWorker = new pdfjs.PDFWorker({
          port: nativeWorker as unknown as undefined,
        });
        const doc = await pdfjs.getDocument({
          data,
          worker: pdfWorker,
        }).promise;
        if (cancelled) {
          void doc.destroy().catch(() => {});
          releaseWorker();
          return;
        }
        docRef.current = doc;
        loadedPathRef.current = file.path;
        pendingRestorePageRef.current =
          isSameDocumentReload && restorePage > 1 ? restorePage : null;
        setState({ kind: "ready", doc });
      } catch (err) {
        releaseWorker();
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:PdfPreview",
          action: "render",
        });
        const failureKind = classifyPdfLoadError(err);
        const message =
          failureKind === "password"
            ? t("office.pdfPasswordProtected", "此 PDF 需要密码，暂不支持预览")
            : failureKind === "invalid"
              ? t("office.pdfInvalid", "PDF 文件损坏或格式无效")
              : err instanceof Error
                ? err.message
                : String(err);
        setState({ kind: "load-error", message });
      }
    }

    void load();
    return () => {
      cancelled = true;
      const doc = docRef.current;
      docRef.current = null;
      if (doc) {
        void doc
          .destroy()
          .catch(() => {})
          .finally(() => releaseWorker());
      } else {
        releaseWorker();
      }
    };
  }, [file.path, draftRelativePath, draftRevision, t, reloadTick]);

  /** 草稿原地刷新后恢复刷新前的 PDF 页码 */
  useEffect(() => {
    if (state.kind !== "ready") return;
    const page = pendingRestorePageRef.current;
    if (page === null) return;
    pendingRestorePageRef.current = null;
    const target = Math.min(page, state.doc.numPages);
    const timer = window.setTimeout(() => {
      const el = containerRef.current;
      const node = el?.querySelector<HTMLElement>(
        `[data-pdf-page="${target}"]`,
      );
      node?.scrollIntoView?.({ block: "start" });
      setCurrentPage(target);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [state]);

  /** 跟随容器尺寸变化重算 Fit width 基准 */
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      if (width > 0) setContainerWidth(width);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [state.kind]);

  /** Ctrl/Cmd + 滚轮缩放（需父级提供缩放回调，否则不拦截原滚轮） */
  useEffect(() => {
    if (!onZoomChange) return;
    const el = containerRef.current;
    if (!el) return;
    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const next = computeWheelZoom(contentZoom, event.deltaY);
      if (next !== contentZoom) {
        const rect = el.getBoundingClientRect();
        pendingZoomAnchorRef.current = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
          scrollLeft: el.scrollLeft,
          scrollTop: el.scrollTop,
          zoom: contentZoom,
        };
        onZoomChange(next);
      }
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, [contentZoom, onZoomChange, state.kind]);

  /** 缩放后保持锚点（滚轮指针 / 视口中心）处内容原位 */
  useLayoutEffect(() => {
    const previous = previousZoomRef.current;
    previousZoomRef.current = contentZoom;
    const pendingAnchor = pendingZoomAnchorRef.current;
    pendingZoomAnchorRef.current = null;
    if (previous === contentZoom) return;
    const el = containerRef.current;
    if (!el || state.kind !== "ready") return;
    const anchor: ZoomAnchor = pendingAnchor ?? {
      x: el.clientWidth / 2,
      y: el.clientHeight / 2,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      zoom: previous,
    };
    const next = computeAnchoredScroll(anchor, contentZoom, {
      left: el.scrollWidth - el.clientWidth,
      top: el.scrollHeight - el.clientHeight,
    });
    el.scrollLeft = next.scrollLeft;
    el.scrollTop = next.scrollTop;
  }, [contentZoom, state.kind]);

  const totalPages = state.kind === "ready" ? state.doc.numPages : 0;
  const pageWidth = computePdfPageWidth(containerWidth, contentZoom);

  /** 跟随滚动位置更新当前页（用于工具栏页码与上一页/下一页） */
  useEffect(() => {
    if (state.kind !== "ready") return;
    const el = containerRef.current;
    if (!el) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const box = el.getBoundingClientRect();
      const center = box.top + box.height / 2;
      const rects = Array.from(
        el.querySelectorAll<HTMLElement>("[data-pdf-page]"),
      ).map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          page: Number(node.dataset.pdfPage),
          top: rect.top,
          bottom: rect.bottom,
        };
      });
      const next = pickCurrentPdfPage(rects, center);
      setCurrentPage((prev) => (prev === next ? prev : next));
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
  }, [state.kind, pageWidth]);

  const goToPage = useCallback(
    (target: number) => {
      const el = containerRef.current;
      if (!el || totalPages <= 0) return;
      const page = Math.min(Math.max(1, target), totalPages);
      const node = el.querySelector<HTMLElement>(`[data-pdf-page="${page}"]`);
      if (!node) return;
      node.scrollIntoView({ block: "start", behavior: "smooth" });
      setCurrentPage(page);
    },
    [totalPages],
  );

  /** 办公模块：上报 PDF 当前页/选区/区域锚点供 AI 文件上下文使用 */
  useEffect(() => {
    if (!isOfficePreview || state.kind !== "ready") return;
    setPreviewAnchor({
      kind: "pdf",
      page: currentPage,
      pageCount: state.doc.numPages,
      ...(pdfSelectedText ? { selectedText: pdfSelectedText } : {}),
      ...(pdfRegionAnchor && pdfRegionAnchor.page === currentPage
        ? {
            region: {
              x: pdfRegionAnchor.x,
              y: pdfRegionAnchor.y,
              width: pdfRegionAnchor.width,
              height: pdfRegionAnchor.height,
            },
          }
        : {}),
    });
  }, [
    currentPage,
    isOfficePreview,
    state,
    setPreviewAnchor,
    pdfSelectedText,
    pdfRegionAnchor,
  ]);

  /** 切换页码时清理旧页选区/区域锚点 */
  useEffect(() => {
    setPdfSelectedText("");
    setPdfRegionAnchor((prev) =>
      prev && prev.page !== currentPage ? null : prev,
    );
  }, [currentPage]);

  /** 办公模块：消费 AI 回答定位标记中的 PDF 页码目标 */
  useEffect(() => {
    if (
      !isOfficePreview ||
      state.kind !== "ready" ||
      !pendingFocusAnchor ||
      pendingFocusAnchor.target.kind !== "pdf"
    ) {
      return;
    }
    goToPage(pendingFocusAnchor.target.page);
    setPdfFocusHighlightPage(pendingFocusAnchor.target.page);
    clearPendingFocusAnchor();
  }, [
    pendingFocusAnchor,
    isOfficePreview,
    state,
    goToPage,
    clearPendingFocusAnchor,
  ]);

  /** AI 定位/修改后短暂高亮目标 PDF 页面 */
  useEffect(() => {
    if (pdfFocusHighlightPage === null) return;
    const timer = window.setTimeout(() => {
      const pageHost = containerRef.current?.querySelector<HTMLElement>(
        `[data-pdf-page="${pdfFocusHighlightPage}"]`,
      );
      const target =
        pageHost?.firstElementChild instanceof HTMLElement
          ? pageHost.firstElementChild
          : pageHost;
      highlightOfficeFocusElement(target);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pdfFocusHighlightPage]);

  const startPdfTextEdit = useCallback(
    (
      page: number,
      point: { x: number; y: number; leftPct: number; topPct: number },
    ) => {
      if (!isOfficePreview || !selectedFile) return;
      setPdfTextEdit({
        page,
        xPt: point.x,
        yPt: point.y,
        leftPct: point.leftPct,
        topPct: point.topPct,
        tool: pdfInlineTool,
        text: "",
        busy: false,
      });
    },
    [isOfficePreview, selectedFile, pdfInlineTool],
  );

  const commitPdfTextEdit = useCallback(async () => {
    const editing = pdfTextEdit;
    if (!editing || editing.busy || !selectedFile) return;
    const text = editing.text.trim();
    if (!text) {
      setPdfTextEdit((prev) =>
        prev
          ? {
              ...prev,
              error:
                prev.tool === "image"
                  ? t("office.pdfInlineImageRequired", "请选择或输入图片路径")
                  : prev.tool === "stamp"
                    ? t("office.pdfInlineStampRequired", "请输入印章文字")
                    : prev.tool === "annotation"
                      ? t("office.pdfInlineAnnotationRequired", "请输入批注内容")
                      : t("office.pdfInlineTextRequired", "请输入要叠加的文字"),
            }
          : prev,
      );
      return;
    }
    setPdfTextEdit((prev) =>
      prev ? { ...prev, busy: true, error: undefined } : prev,
    );
    const operation: Record<string, unknown> =
      editing.tool === "image"
        ? {
            action: "image_overlay",
            page: editing.page,
            x: editing.xPt,
            y: editing.yPt,
            image_path: text,
            opacity: 1,
          }
        : editing.tool === "stamp"
        ? {
            action: "stamp",
            page: editing.page,
            text,
            x: editing.xPt,
            y: editing.yPt,
            font_size: 18,
            color: "#CC0000",
            rotation: 0,
            opacity: 1,
          }
        : editing.tool === "annotation"
          ? {
              action: "annotation",
              annotation_type: "note",
              page: editing.page,
              text,
              x: editing.xPt,
              y: editing.yPt,
              width: 220,
              height: 60,
              color: "#FFF3B0",
              opacity: 0.95,
            }
          : {
              action: "text_overlay",
              page: editing.page,
              text,
              x: editing.xPt,
              y: editing.yPt,
              font_size: 14,
              color: "#111111",
            };
    const result = await applyInlineOfficeEdit(selectedFile, operation);
    if (!result.ok) {
      setPdfTextEdit((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              error: result.error ?? t("office.pdfInlineTextFailed", "文字叠加失败"),
            }
          : prev,
      );
      return;
    }
    setPdfTextEdit(null);
  }, [pdfTextEdit, selectedFile, t]);

  const addPdfHighlight = useCallback(
    async (
      page: number,
      rect: { x: number; y: number; width: number; height: number },
    ) => {
      if (!selectedFile) return;
      const result = await applyInlineOfficeEdit(selectedFile, {
        action: "annotation",
        annotation_type: "highlight",
        page,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        color: "#FFE066",
        opacity: 0.35,
      });
      if (!result.ok) {
        setPdfInlineError(
          result.error ?? t("office.pdfInlineHighlightFailed", "高亮批注失败"),
        );
        return;
      }
      setPdfInlineError(null);
      setPdfRegionAnchor({ page, ...rect });
    },
    [selectedFile, t],
  );

  /** 全文搜索：逐页取文本内容聚合命中（大小写不敏感），并定位到首个命中页 */
  useEffect(() => {
    if (state.kind !== "ready" || !searchQuery.trim()) {
      setSearchMatches([]);
      setActiveMatch(-1);
      setSearching(false);
      return;
    }
    const doc = state.doc;
    const query = searchQuery;
    let cancelled = false;
    setSearching(true);

    async function run() {
      try {
        const pageTexts: string[] = [];
        for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
          if (cancelled) return;
          const page = await doc.getPage(pageNumber);
          const content = await page.getTextContent();
          pageTexts.push(
            content.items
              .map((item) => ("str" in item ? item.str : ""))
              .join(""),
          );
        }
        if (cancelled) return;
        const hits = collectPdfSearchHits(pageTexts, query, searchOptions);
        setSearchMatches(hits);
        setActiveMatch(hits.length > 0 ? 0 : -1);
        if (hits.length > 0) goToPage(hits[0]!.page);
      } catch (err) {
        if (!cancelled) {
          handleClientError(err, {
            module: "components:chat:PdfPreview",
            action: "search",
          });
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [state, searchQuery, searchOptions, goToPage]);

  const searchRegexInvalid =
    searchQuery.trim() !== "" &&
    searchOptions.regex &&
    !hasValidSearchPattern(searchQuery, searchOptions);

  const goToMatch = useCallback(
    (index: number) => {
      if (searchMatches.length === 0) return;
      const normalized =
        ((index % searchMatches.length) + searchMatches.length) %
        searchMatches.length;
      setActiveMatch(normalized);
      goToPage(searchMatches[normalized]!.page);
    },
    [searchMatches, goToPage],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
  }, []);

  /** 载入文档书签/大纲并解析各项页码（用于高亮当前章节；解析失败不影响点击跳转） */
  useEffect(() => {
    if (state.kind !== "ready") return;
    const doc = state.doc;
    let cancelled = false;

    async function loadOutline() {
      try {
        const nodes = await doc.getOutline();
        if (cancelled) return;
        const items = flattenPdfOutline(
          (nodes ?? []) as unknown as PdfOutlineNode[],
        );
        setOutline(items);
        if (items.length === 0) return;
        const settled = await Promise.allSettled(
          items.map((item) =>
            item.dest
              ? resolvePdfOutlineDestPage(doc, item.dest)
              : Promise.resolve(null),
          ),
        );
        if (cancelled) return;
        const pages: Record<string, number> = {};
        settled.forEach((result, index) => {
          const item = items[index]!;
          if (
            result.status === "fulfilled" &&
            typeof result.value === "number"
          ) {
            pages[item.id] = result.value;
          }
        });
        setOutlinePages(pages);
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:PdfPreview",
          action: "loadOutline",
        });
      }
    }

    void loadOutline();
    return () => {
      cancelled = true;
    };
  }, [state]);

  const activeOutlineId = useMemo(
    () => pickActivePdfOutlineId(outline, outlinePages, currentPage),
    [outline, outlinePages, currentPage],
  );

  const goToOutline = useCallback(
    async (dest: unknown) => {
      if (!dest || state.kind !== "ready") return;
      try {
        const page = await resolvePdfOutlineDestPage(state.doc, dest);
        if (page !== null) goToPage(page);
      } catch (err) {
        handleClientError(err, {
          module: "components:chat:PdfPreview",
          action: "resolveOutline",
        });
      }
    },
    [state, goToPage],
  );

  // 键盘翻页（PageUp/PageDown、方向键、Home/End）；搜索输入框聚焦时不拦截
  useEffect(() => {
    if (state.kind !== "ready") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        goToPage(currentPage - 1);
      } else if (event.key === "ArrowRight" || event.key === "PageDown") {
        event.preventDefault();
        goToPage(currentPage + 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        goToPage(1);
      } else if (event.key === "End") {
        event.preventDefault();
        goToPage(totalPages);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.kind, currentPage, totalPages, goToPage]);

  if (state.kind === "loading") {
    return (
      <div
        ref={containerRef}
        className="flex-1 overflow-auto p-3 bg-gray-100 dark:bg-neutral-950 office-preview-scroll"
      >
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col items-center gap-3"
        >
          {[0, 1].map((index) => (
            <div
              key={index}
              className="w-full max-w-[640px] h-80 bg-white dark:bg-gray-800 rounded-sm shadow-sm ring-1 ring-black/5 animate-pulse"
            />
          ))}
          <p className="text-xs text-gray-400 dark:text-gray-500">
            {t("common.loading", "加载中...")}
          </p>
        </div>
      </div>
    );
  }

  if (state.kind === "load-error") {
    return (
      <div
        ref={containerRef}
        className="flex-1 flex items-center justify-center p-8 bg-gray-100 dark:bg-neutral-950"
      >
        <div className="text-center">
          <p className="text-sm text-red-500 dark:text-red-400 mb-2">
            {t("chat.previewRenderFailed", "预览渲染失败")}
          </p>
          <p className="text-xs text-gray-400 dark:text-gray-500 mb-3 break-all">
            {state.message}
          </p>
          <button
            type="button"
            onClick={retry}
            className="px-3 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors"
          >
            {t("common.retry", "重试")}
          </button>
        </div>
      </div>
    );
  }

  const { doc } = state;
  const pageNumbers = Array.from({ length: doc.numPages }, (_, i) => i + 1);
  const activeHit = activeMatch >= 0 ? searchMatches[activeMatch] : undefined;
  const currentPdfAnchor = () => {
    const selectionText =
      window.getSelection()?.toString().trim() || pdfSelectedText;
    return {
      kind: "pdf" as const,
      page: currentPage,
      pageCount: doc.numPages,
      ...(selectionText
        ? { selectedText: selectionText.slice(0, 2000) }
        : {}),
      ...(pdfRegionAnchor && pdfRegionAnchor.page === currentPage
        ? {
            region: {
              x: pdfRegionAnchor.x,
              y: pdfRegionAnchor.y,
              width: pdfRegionAnchor.width,
              height: pdfRegionAnchor.height,
            },
          }
        : {}),
    };
  };
  const handlePdfSelectionMouseUp = () => {
    if (!isOfficePreview || highlightModeRef.current) return;
    const selectionText = window.getSelection()?.toString().trim() ?? "";
    setPdfSelectedText(selectionText.slice(0, 2000));
  };
  const aiPromptFor = (
    mode: "ask" | "edit",
    anchor: ReturnType<typeof currentPdfAnchor>,
  ) => {
    if (anchor.selectedText) {
      return mode === "ask"
        ? t("office.pdfAskSelectionPrompt", "请帮我分析选中的内容：")
        : t("office.pdfEditSelectionPrompt", "请按我的要求修改选中的内容：");
    }
    if (anchor.region) {
      const values = {
        page: currentPage,
        x: anchor.region.x,
        y: anchor.region.y,
        width: anchor.region.width,
        height: anchor.region.height,
      };
      return mode === "ask"
        ? t(
            "office.pdfAskRegionPrompt",
            "请帮我分析第 {{page}} 页选区区域（x:{{x}}, y:{{y}}, {{width}}×{{height}} pt）：",
            values,
          )
        : t(
            "office.pdfEditRegionPrompt",
            "请按我的要求修改第 {{page}} 页选区区域（x:{{x}}, y:{{y}}, {{width}}×{{height}} pt）：",
            values,
          );
    }
    return mode === "ask"
      ? t("office.pdfAskAiPagePrompt", "请帮我分析第 {{page}} 页的内容：", {
          page: currentPage,
        })
      : t("office.pdfEditPagePrompt", "请按我的要求修改第 {{page}} 页：", {
          page: currentPage,
        });
  };
  const handleAskAiPage = () => {
    if (!selectedFile) return;
    const anchor = currentPdfAnchor();
    const selectedText = anchor.selectedText;
    const ref = contextRefFromFile(selectedFile, anchor, {
      source: "selection",
      ...(selectedText ? { excerpt: selectedText } : {}),
    });
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(aiPromptFor("ask", anchor));
  };
  const handleEditAiPage = () => {
    if (!selectedFile) return;
    const anchor = currentPdfAnchor();
    const selectedText = anchor.selectedText;
    const ref = contextRefFromFile(selectedFile, anchor, {
      source: "selection",
      ...(selectedText ? { excerpt: selectedText } : {}),
    });
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(aiPromptFor("edit", anchor));
  };
  const navButtonClass =
    "flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-600 transition-colors hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700";

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onMouseUp={handlePdfSelectionMouseUp}
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-neutral-900">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => goToPage(currentPage - 1)}
            disabled={currentPage <= 1}
            aria-label={t("office.pdfPrevPage", "上一页")}
            className={navButtonClass}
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
                d="M15 19l-7-7 7-7"
              />
            </svg>
          </button>
          <span
            data-testid="pdf-page-count"
            className="flex items-center gap-1 text-gray-600 dark:text-gray-300"
          >
            <span>{t("office.pdfPagePrefix", "第")}</span>
            <input
              type="text"
              inputMode="numeric"
              value={pageInput}
              onChange={(event) =>
                setPageInput(event.target.value.replace(/[^\d]/g, ""))
              }
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  const target = parsePdfPageInput(pageInput, doc.numPages);
                  if (target !== null) {
                    setPageInput(String(target));
                    goToPage(target);
                  } else {
                    setPageInput(String(currentPage));
                  }
                }
              }}
              onBlur={() => setPageInput(String(currentPage))}
              aria-label={t("office.pdfJumpPage", "跳转到页码")}
              title={t("office.pdfJumpPage", "跳转到页码")}
              data-testid="pdf-page-input"
              className="h-6 w-11 rounded border border-gray-300 bg-white px-1 text-center text-xs text-gray-700 outline-none focus:border-blue-500 dark:border-gray-600 dark:bg-neutral-800 dark:text-gray-200"
            />
            <span>
              {t("office.pdfPageSuffix", "/ {{total}} 页", {
                total: doc.numPages,
              })}
            </span>
          </span>
          <button
            type="button"
            onClick={() => goToPage(currentPage + 1)}
            disabled={currentPage >= doc.numPages}
            aria-label={t("office.pdfNextPage", "下一页")}
            className={navButtonClass}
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
                d="M9 5l7 7-7 7"
              />
            </svg>
          </button>
        </div>
        <div className="flex items-center gap-1">
          {isOfficePreview && (
            <>
              <label className="flex items-center gap-1 text-[10px] text-gray-600 dark:text-gray-300">
                <span>{t("office.pdfInlineToolLabel", "页内工具")}</span>
                <select
                  data-testid="pdf-inline-tool"
                  value={pdfInlineTool}
                  onChange={(event) => {
                    setPdfInlineTool(event.target.value as PdfInlineTool);
                    setPdfInlineError(null);
                  }}
                  className="h-5 rounded border border-gray-300 bg-white px-1 text-[10px] text-gray-700 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-200"
                >
                  <option value="text">
                    {t("office.pdfInlineToolText", "文字")}
                  </option>
                  <option value="stamp">
                    {t("office.pdfInlineToolStamp", "印章")}
                  </option>
                  <option value="annotation">
                    {t("office.pdfInlineToolAnnotation", "批注")}
                  </option>
                  <option value="highlight">
                    {t("office.pdfInlineToolHighlight", "高亮")}
                  </option>
                  <option value="image">
                    {t("office.pdfInlineToolImage", "图片")}
                  </option>
                </select>
              </label>
              {pdfInlineError && (
                <span
                  role="alert"
                  data-testid="pdf-inline-error"
                  className="max-w-[180px] truncate text-[10px] text-red-600 dark:text-red-400"
                  title={pdfInlineError}
                >
                  {pdfInlineError}
                </span>
              )}
              <button
                type="button"
                data-testid="pdf-ask-ai-page"
                onClick={handleAskAiPage}
                disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
                title={t("office.pdfAskAiPage", "询问 AI 关于本页")}
                className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] text-blue-600 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300"
              >
                {t("office.pdfAskAiPage", "询问 AI 本页")}
              </button>
              <button
                type="button"
                data-testid="pdf-ask-ai-edit"
                onClick={handleEditAiPage}
                disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
                title={t("office.pdfEditPage", "让 AI 修改本页")}
                className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-600 hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300"
              >
                {t("office.pdfEditPage", "让 AI 修改本页")}
              </button>
            </>
          )}
          {searchOpen ? (
            <>
              <input
                ref={searchInputRef}
                autoFocus
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    goToMatch(activeMatch + (event.shiftKey ? -1 : 1));
                  } else if (event.key === "Escape") {
                    closeSearch();
                  }
                }}
                placeholder={t("office.pdfSearchPlaceholder", "在文档中搜索")}
                aria-label={t("office.pdfSearchPlaceholder", "在文档中搜索")}
                data-testid="pdf-search-input"
                className="h-6 w-36 rounded border border-gray-300 bg-white px-2 text-xs text-gray-700 outline-none focus:border-blue-500 dark:border-gray-600 dark:bg-neutral-800 dark:text-gray-200"
              />
              <SearchOptionToggles
                value={searchOptions}
                onChange={(next) => {
                  setSearchOptions(next);
                  setActiveMatch(searchQuery.trim() ? 0 : -1);
                }}
                testIdPrefix="pdf-search"
              />
              <span
                data-testid="pdf-search-count"
                className="min-w-[48px] text-center text-[11px] text-gray-500 dark:text-gray-400"
              >
                {searchQuery.trim()
                  ? searchRegexInvalid
                    ? t("office.codeSearchInvalidRegex", "正则表达式无效")
                    : searching
                      ? t("common.loading", "加载中...")
                      : searchMatches.length > 0
                        ? t(
                            "office.pdfSearchPosition",
                            "{{current}} / {{total}}",
                            {
                              current: activeMatch + 1,
                              total: searchMatches.length,
                            },
                          )
                        : t("office.pdfSearchNoResult", "无结果")
                  : ""}
              </span>
              <button
                type="button"
                onClick={() => goToMatch(activeMatch - 1)}
                disabled={searchMatches.length === 0}
                aria-label={t("office.pdfSearchPrev", "上一个匹配")}
                className={navButtonClass}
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
                    d="M5 15l7-7 7 7"
                  />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => goToMatch(activeMatch + 1)}
                disabled={searchMatches.length === 0}
                aria-label={t("office.pdfSearchNext", "下一个匹配")}
                className={navButtonClass}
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
                    d="M19 9l-7 7-7-7"
                  />
                </svg>
              </button>
              <button
                type="button"
                onClick={closeSearch}
                aria-label={t("common.close", "关闭")}
                className={navButtonClass}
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
                    d="M6 6l12 12M18 6L6 18"
                  />
                </svg>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label={t("office.pdfSearch", "搜索")}
              className={navButtonClass}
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
      </div>
      <div className="flex min-h-0 flex-1">
        {outline.length > 0 && (
          <aside
            data-testid="pdf-outline"
            aria-label={t("office.pdfOutline", "文档大纲")}
            className="office-preview-scroll hidden w-52 shrink-0 overflow-auto border-r border-gray-200 bg-gray-50 px-2 py-3 text-xs dark:border-neutral-700 dark:bg-neutral-900 md:block"
          >
            <p className="mb-2 px-1 font-medium text-gray-500 dark:text-gray-400">
              {t("office.pdfOutline", "文档大纲")}
            </p>
            <nav className="space-y-0.5">
              {outline.map((item) => {
                const active = activeOutlineId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={!item.dest}
                    aria-current={active ? "true" : undefined}
                    onClick={() => void goToOutline(item.dest)}
                    title={item.title}
                    style={{ paddingLeft: `${item.depth * 10 + 6}px` }}
                    className={`block w-full truncate rounded py-1 pr-1 text-left disabled:cursor-default disabled:text-gray-400 ${
                      active
                        ? "bg-blue-50 font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                        : "text-gray-700 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-neutral-800"
                    }`}
                  >
                    {item.title}
                  </button>
                );
              })}
            </nav>
          </aside>
        )}
        <div
          ref={containerRef}
          className="min-h-0 min-w-0 flex-1 overflow-auto p-3 bg-gray-100 dark:bg-neutral-950 office-preview-scroll"
        >
          <div className="flex flex-col items-center gap-3">
            {pageNumbers.map((pageNumber) => (
              <PdfPage
                key={pageNumber}
                doc={doc}
                pageNumber={pageNumber}
                width={pageWidth}
                searchQuery={searchQuery}
                searchOptions={searchOptions}
                activeOccurrence={
                  activeHit?.page === pageNumber ? activeHit.occurrence : -1
                }
                textEdit={
                  pdfTextEdit && pdfTextEdit.page === pageNumber
                    ? pdfTextEdit
                    : null
                }
                inlineTool={pdfInlineTool}
                imageSuggestions={imageSuggestions}
                highlightMode={pdfInlineTool === "highlight"}
                onPageDoubleClick={
                  isOfficePreview &&
                  selectedFile &&
                  pdfInlineTool !== "highlight"
                    ? startPdfTextEdit
                    : undefined
                }
                onAddHighlight={
                  isOfficePreview && selectedFile ? addPdfHighlight : undefined
                }
                onTextEditChange={(text) =>
                  setPdfTextEdit((prev) =>
                    prev ? { ...prev, text } : prev,
                  )
                }
                onTextEditSave={() => void commitPdfTextEdit()}
                onTextEditCancel={() => setPdfTextEdit(null)}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 把当前激活的搜索命中滚动到视口居中（无激活命中时不动作） */
function scrollActiveMatchIntoView(container: HTMLElement | null): void {
  const active = container?.querySelector<HTMLElement>(
    "mark.pdf-search-mark-active",
  );
  active?.scrollIntoView({ block: "center", behavior: "smooth" });
}

interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  width: number;
  /** 当前搜索关键词（空串表示不搜索） */
  searchQuery?: string;
  /** 搜索匹配选项（大小写/全词/正则） */
  searchOptions?: SearchMatchOptions;
  /** 本页内当前激活命中序号（-1 表示无） */
  activeOccurrence?: number;
  textEdit?: PdfInlineTextEdit | null;
  inlineTool?: PdfInlineTool;
  imageSuggestions?: string[];
  highlightMode?: boolean;
  onPageDoubleClick?: (
    page: number,
    point: { x: number; y: number; leftPct: number; topPct: number },
  ) => void;
  onAddHighlight?: (
    page: number,
    rect: { x: number; y: number; width: number; height: number },
  ) => void;
  onTextEditChange?: (text: string) => void;
  onTextEditSave?: () => void;
  onTextEditCancel?: () => void;
}

function PdfPage({
  doc,
  pageNumber,
  width,
  searchQuery = "",
  searchOptions = DEFAULT_SEARCH_MATCH_OPTIONS,
  activeOccurrence = -1,
  textEdit = null,
  inlineTool = "text",
  imageSuggestions = [],
  highlightMode = false,
  onPageDoubleClick,
  onAddHighlight,
  onTextEditChange,
  onTextEditSave,
  onTextEditCancel,
}: PdfPageProps) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [status, setStatus] = useState<
    "unrendered" | "rendering" | "ready" | "render-error"
  >("unrendered");
  const [error, setError] = useState<string | null>(null);
  const [highlightDrag, setHighlightDrag] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);
  /** 单页渲染尝试次数：失败后点「重试」只重绘本页，不重载整份文档 */
  const [renderAttempt, setRenderAttempt] = useState(0);
  /** 串行化本页渲染任务：上一次取消/完成后再开始下一次，避免 pdfjs 页代理并发冲突 */
  const renderQueueRef = useRef<Promise<void>>(Promise.resolve());
  // 渲染协程读取最新搜索条件（避免把搜索词放进重绘依赖导致整页重绘）
  const searchRef = useRef({
    query: searchQuery,
    options: searchOptions,
    active: activeOccurrence,
  });
  searchRef.current = {
    query: searchQuery,
    options: searchOptions,
    active: activeOccurrence,
  };

  // 搜索条件变化时，在已渲染文本层上即时重算高亮；激活命中滚动到视口居中
  useEffect(() => {
    const div = textLayerRef.current;
    if (status !== "ready" || !div) return;
    applySearchHighlights(div, searchQuery, activeOccurrence, searchOptions);
    if (activeOccurrence >= 0) scrollActiveMatchIntoView(div);
  }, [status, searchQuery, activeOccurrence, searchOptions]);

  // 懒渲染：进入视口附近才绘制
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let cancelRender: (() => void) | null = null;
    let textLayer: { cancel?: () => void } | null = null;
    setError(null);
    // 首次渲染显示占位；缩放/重排时保留旧位图直到新位图就绪，避免闪烁
    setStatus((prev) => (prev === "ready" ? prev : "rendering"));

    async function render() {
      if (cancelled) return;
      const page = await doc.getPage(pageNumber);
      if (cancelled) return;
      const target = canvasRef.current;
      if (!target) return;

      const unscaled = page.getViewport({ scale: 1 });
      const cssScale = Math.max(1, width) / unscaled.width;
      const cssViewport = page.getViewport({ scale: cssScale });
      const viewport = page.getViewport({
        scale: computePdfRasterScale(
          unscaled.width,
          unscaled.height,
          cssScale,
          window.devicePixelRatio || 1,
        ),
      });
      // 先画到离屏画布，成功后一次性复制到可见画布（对齐 dsh：保留旧位图、避免同画布并发渲染）
      const buffer = (target.ownerDocument ?? document).createElement("canvas");
      const bufferContext = buffer.getContext("2d");
      if (!bufferContext) {
        throw new Error(t("chat.previewRenderFailed", "预览渲染失败"));
      }
      buffer.width = Math.floor(viewport.width);
      buffer.height = Math.floor(viewport.height);

      try {
        const task = page.render({
          canvas: buffer,
          canvasContext: bufferContext,
          viewport,
        });
        cancelRender = () => task.cancel();
        await task.promise;
        cancelRender = null;
        if (cancelled) return;
        const context = target.getContext("2d");
        if (!context) {
          throw new Error(t("chat.previewRenderFailed", "预览渲染失败"));
        }
        target.width = buffer.width;
        target.height = buffer.height;
        context.drawImage(buffer, 0, 0);
      } finally {
        buffer.width = 0;
        buffer.height = 0;
      }

      if (cancelled) return;
      setStatus("ready");

      // 可选中文本层（对齐 dsh：canvas 之上叠加透明文本层）
      const textLayerDiv = textLayerRef.current;
      if (textLayerDiv) {
        textLayerDiv.innerHTML = "";
        try {
          const [pdfjs, textContent] = await Promise.all([
            import("pdfjs-dist/legacy/build/pdf.mjs"),
            page.getTextContent(),
          ]);
          if (cancelled) return;
          const layer = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textLayerDiv,
            viewport: cssViewport,
          });
          textLayer = layer;
          await layer.render();
          if (!cancelled && searchRef.current.query.trim()) {
            applySearchHighlights(
              textLayerDiv,
              searchRef.current.query,
              searchRef.current.active,
              searchRef.current.options,
            );
            if (searchRef.current.active >= 0) {
              scrollActiveMatchIntoView(textLayerDiv);
            }
          }
        } catch (err) {
          if (!cancelled) {
            handleClientError(err, {
              module: "components:chat:PdfPreview",
              action: "renderTextLayer",
            });
          }
        }
      }
    }

    const run = async () => {
      try {
        await render();
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:PdfPreview",
          action: "renderPage",
        });
        setError(err instanceof Error ? err.message : String(err));
        setStatus("render-error");
      }
    };

    const queued = renderQueueRef.current.then(run);
    renderQueueRef.current = queued;
    return () => {
      cancelled = true;
      cancelRender?.();
      textLayer?.cancel?.();
      const div = textLayerRef.current;
      if (div) div.innerHTML = "";
    };
  }, [doc, pageNumber, width, t, visible, renderAttempt]);

  const pointInPage = (
    event: ReactPointerEvent<HTMLDivElement>,
    rect: DOMRect,
  ) => {
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
    return {
      x,
      y,
      xPct: rect.width > 0 ? (x / rect.width) * 100 : 0,
      yPct: rect.height > 0 ? (y / rect.height) * 100 : 0,
    };
  };

  const handleHighlightPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!highlightMode || !onAddHighlight) return;
    if (event.button !== undefined && event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const p = pointInPage(event, rect);
    setHighlightDrag({
      startX: p.xPct,
      startY: p.yPct,
      curX: p.xPct,
      curY: p.yPct,
    });
  };

  const handleHighlightPointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!highlightDrag) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    event.preventDefault();
    const p = pointInPage(event, rect);
    setHighlightDrag((prev) =>
      prev ? { ...prev, curX: p.xPct, curY: p.yPct } : prev,
    );
  };

  const handleHighlightPointerUp = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!highlightDrag || !onAddHighlight) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (rect.width <= 0 || rect.height <= 0) {
      setHighlightDrag(null);
      return;
    }
    event.preventDefault();
    const p = pointInPage(event, rect);
    const drag = highlightDrag;
    setHighlightDrag(null);
    const xMin = Math.min(drag.startX, p.xPct);
    const xMax = Math.max(drag.startX, p.xPct);
    const yMin = Math.min(drag.startY, p.yPct);
    const yMax = Math.max(drag.startY, p.yPct);
    if (xMax - xMin < 0.8 || yMax - yMin < 0.8) return;
    void (async () => {
      const page = await doc.getPage(pageNumber);
      const unscaled = page.getViewport({ scale: 1 });
      const xPt = Math.round((xMin / 100) * unscaled.width);
      const widthPt = Math.round(((xMax - xMin) / 100) * unscaled.width);
      const yTopPt = Math.round((yMin / 100) * unscaled.height);
      const heightPt = Math.round(((yMax - yMin) / 100) * unscaled.height);
      const yPt = Math.round(unscaled.height - yTopPt - heightPt);
      if (widthPt < 2 || heightPt < 2) return;
      onAddHighlight(pageNumber, {
        x: Math.max(0, Math.min(unscaled.width - widthPt, xPt)),
        y: Math.max(0, Math.min(unscaled.height - heightPt, yPt)),
        width: Math.min(widthPt, unscaled.width),
        height: Math.min(heightPt, unscaled.height),
      });
    })().catch(() => {
      // @ignore-catch — 拖拽坐标换算失败不影响预览
    });
  };

  const handlePageDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onPageDoubleClick) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const offsetX = event.clientX - rect.left;
    const offsetY = event.clientY - rect.top;
    if (offsetX < 0 || offsetY < 0 || offsetX > rect.width || offsetY > rect.height) {
      return;
    }
    event.stopPropagation();
    void (async () => {
      const page = await doc.getPage(pageNumber);
      const unscaled = page.getViewport({ scale: 1 });
      const xPt = Math.round((offsetX / rect.width) * unscaled.width);
      const yPt = Math.round((1 - offsetY / rect.height) * unscaled.height);
      const leftPct = (offsetX / rect.width) * 100;
      const topPct = (offsetY / rect.height) * 100;
      onPageDoubleClick(pageNumber, {
        x: Math.max(0, Math.min(unscaled.width, xPt)),
        y: Math.max(0, Math.min(unscaled.height, yPt)),
        leftPct,
        topPct,
      });
    })().catch(() => {
      // @ignore-catch — 单次双击坐标换算失败不影响预览
    });
  };

  return (
    <div
      ref={hostRef}
      className="flex w-full justify-center"
      data-pdf-page={pageNumber}
    >
      {status === "render-error" ? (
        <div className="w-full max-w-md p-6 text-center bg-white dark:bg-gray-900 rounded-sm shadow-sm ring-1 ring-black/5">
          <p className="text-xs text-red-500 dark:text-red-400">
            {t("chat.previewRenderFailed", "预览渲染失败")}
          </p>
          {error && (
            <p className="mt-1 text-[11px] text-gray-400 dark:text-gray-500 break-all">
              {error}
            </p>
          )}
          <button
            type="button"
            data-testid="pdf-page-retry"
            onClick={() => {
              setError(null);
              setStatus("rendering");
              setRenderAttempt((value) => value + 1);
            }}
            className="mt-2 px-3 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors"
          >
            {t("common.retry", "重试")}
          </button>
        </div>
      ) : (
        <div
          className={`relative ${
            highlightMode ? "cursor-crosshair select-none" : ""
          }`}
          style={{ width: `${width}px` }}
          title={
            highlightMode
              ? t(
                  "office.pdfInlineHighlightHint",
                  "在页面上拖动绘制高亮批注",
                )
              : onPageDoubleClick
                ? t("office.pdfInlineHintFor", "双击页面位置添加{{tool}}", {
                    tool: t(
                      inlineTool === "stamp"
                        ? "office.pdfInlineToolStamp"
                        : inlineTool === "annotation"
                          ? "office.pdfInlineToolAnnotation"
                          : inlineTool === "image"
                            ? "office.pdfInlineToolImage"
                            : "office.pdfInlineToolText",
                      inlineTool === "stamp"
                        ? "印章"
                        : inlineTool === "annotation"
                          ? "批注"
                          : inlineTool === "image"
                            ? "图片"
                            : "文字",
                    ),
                  })
                : undefined
          }
          onDoubleClick={handlePageDoubleClick}
          onPointerDown={handleHighlightPointerDown}
          onPointerMove={handleHighlightPointerMove}
          onPointerUp={handleHighlightPointerUp}
        >
          <canvas
            ref={canvasRef}
            className="block w-full bg-white shadow-sm ring-1 ring-black/5"
            style={{
              height: "auto",
              display: status === "ready" ? "block" : "none",
            }}
            aria-label={`PDF ${pageNumber}`}
          />
          <div
            ref={textLayerRef}
            className="pdf-text-layer"
            style={highlightMode ? { pointerEvents: "none" } : undefined}
          />
          {highlightDrag && (
            <div
              data-testid="pdf-highlight-drag"
              className="pointer-events-none absolute z-20 border-2 border-yellow-500 bg-yellow-300/40"
              style={{
                left: `${Math.min(highlightDrag.startX, highlightDrag.curX)}%`,
                top: `${Math.min(highlightDrag.startY, highlightDrag.curY)}%`,
                width: `${Math.abs(highlightDrag.curX - highlightDrag.startX)}%`,
                height: `${Math.abs(highlightDrag.curY - highlightDrag.startY)}%`,
              }}
            />
          )}
          {textEdit && (
            <div
              data-testid="pdf-inline-text-editor"
              className="absolute z-30 flex w-64 max-w-[90%] flex-col gap-1 rounded-md border border-blue-500 bg-white p-1.5 shadow-lg dark:bg-neutral-900"
              style={{
                left: `${textEdit.leftPct}%`,
                top: `${textEdit.topPct}%`,
              }}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {textEdit.tool === "image" ? (
                <>
                  <input
                    data-testid="pdf-inline-text-input"
                    autoFocus
                    type="text"
                    list="pdf-inline-image-paths"
                    value={textEdit.text}
                    disabled={textEdit.busy}
                    placeholder={t(
                      "office.pdfInlineImagePlaceholder",
                      "选择或输入图片路径（PNG/JPEG）",
                    )}
                    aria-label={t(
                      "office.pdfInlineImageEditorLabel",
                      "图片路径",
                    )}
                    onChange={(event) =>
                      onTextEditChange?.(event.target.value)
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        onTextEditCancel?.();
                      } else if (event.key === "Enter") {
                        event.preventDefault();
                        onTextEditSave?.();
                      }
                    }}
                    className="h-7 w-full rounded border border-gray-300 px-1.5 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
                  />
                  <datalist id="pdf-inline-image-paths">
                    {imageSuggestions.map((item) => (
                      <option key={item} value={item} />
                    ))}
                  </datalist>
                </>
              ) : (
                <textarea
                  data-testid="pdf-inline-text-input"
                  autoFocus
                  value={textEdit.text}
                  disabled={textEdit.busy}
                  rows={2}
                  placeholder={t(
                    textEdit.tool === "stamp"
                      ? "office.pdfInlineStampPlaceholder"
                      : textEdit.tool === "annotation"
                        ? "office.pdfInlineAnnotationPlaceholder"
                        : "office.pdfInlineTextPlaceholder",
                    textEdit.tool === "stamp"
                      ? "输入印章文字"
                      : textEdit.tool === "annotation"
                        ? "输入批注内容"
                        : "输入叠加文字",
                  )}
                  aria-label={t(
                    textEdit.tool === "stamp"
                      ? "office.pdfInlineStampEditorLabel"
                      : textEdit.tool === "annotation"
                        ? "office.pdfInlineAnnotationEditorLabel"
                        : "office.pdfInlineTextHint",
                    textEdit.tool === "stamp"
                      ? "印章文字"
                      : textEdit.tool === "annotation"
                        ? "批注内容"
                        : "双击页面位置添加文字",
                  )}
                  onChange={(event) => onTextEditChange?.(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      onTextEditCancel?.();
                    } else if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      onTextEditSave?.();
                    }
                  }}
                  className="min-h-[40px] w-full resize-y rounded border border-gray-300 px-1.5 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
                />
              )}
              <div className="flex items-center gap-1 text-[10px]">
                <button
                  type="button"
                  data-testid="pdf-inline-text-save"
                  disabled={textEdit.busy}
                  onClick={() => onTextEditSave?.()}
                  className="rounded bg-blue-600 px-1.5 py-0.5 text-white hover:bg-blue-700 disabled:opacity-40"
                >
                  {t(
                    textEdit.tool === "image"
                      ? "office.pdfInlineImageSave"
                      : textEdit.tool === "stamp"
                        ? "office.pdfInlineStampSave"
                        : textEdit.tool === "annotation"
                          ? "office.pdfInlineAnnotationSave"
                          : "office.pdfInlineTextSave",
                    textEdit.tool === "image"
                      ? "添加图片"
                      : textEdit.tool === "stamp"
                        ? "添加印章"
                        : textEdit.tool === "annotation"
                          ? "添加批注"
                          : "添加文字",
                  )}
                </button>
                <button
                  type="button"
                  data-testid="pdf-inline-text-cancel"
                  disabled={textEdit.busy}
                  onClick={() => onTextEditCancel?.()}
                  className="rounded border border-gray-300 px-1.5 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-neutral-600 dark:hover:bg-neutral-800"
                >
                  {t("common.cancel", "取消")}
                </button>
              </div>
              {textEdit.error && (
                <div
                  role="alert"
                  data-testid="pdf-inline-text-error"
                  className="text-[10px] text-red-600 dark:text-red-400"
                >
                  {textEdit.error}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {status !== "ready" && status !== "render-error" && (
        <div
          className="bg-white dark:bg-gray-800 rounded-sm shadow-sm ring-1 ring-black/5 animate-pulse"
          style={{ width: `${width}px`, aspectRatio: "3 / 4" }}
        />
      )}
    </div>
  );
}
