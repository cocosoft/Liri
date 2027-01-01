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
} from "react";
import { useTranslation } from "react-i18next";
import type { PDFDocumentProxy, PDFWorker as PdfJsWorker } from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker";
import { http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import { usePreviewFindShortcut } from "../../hooks/usePreviewFindShortcut";
import type { FilePreview } from "../../types";
import {
  collectPdfSearchHits,
  hasValidSearchPattern,
  type PdfSearchHit,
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
import type {
  PdfInlineTextEdit,
  PdfInlineTool,
} from "./PdfInlineOverlayEditor";
import { usePdfFormFields } from "./usePdfFormFields";
import { usePdfFormFieldFocus } from "./usePdfFormFieldFocus";
import { usePdfOverlayEditing } from "./usePdfOverlayEditing";
import { PdfPage } from "./PdfPage";
import { PdfOverlayInspector } from "./PdfOverlayInspector";
import { PdfOverlayMultiInspector } from "./PdfOverlayMultiInspector";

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
  | {
      kind: "load-error";
      message: string;
      failureKind?: import("./pdfPreviewLayout").PdfLoadFailureKind;
    };

import {
  classifyPdfLoadError,
  computePdfPageWidth,
  parsePdfPageInput,
  pickCurrentPdfPage,
} from "./pdfPreviewLayout";
export {
  PDF_MAX_RASTER_PIXELS,
  classifyPdfLoadError,
  computePdfPageWidth,
  computePdfRasterScale,
  parsePdfPageInput,
  pickCurrentPdfPage,
} from "./pdfPreviewLayout";
export type { PdfLoadFailureKind, PdfPageRect } from "./pdfPreviewLayout";

export default function PdfPreview({
  file,
  contentZoom = 100,
  onZoomChange,
  draftRelativePath,
  draftRevision,
}: PdfPreviewProps) {
  const { t } = useTranslation();
  const selectedFile = useOfficeStore((state) => state.selectedFile);
  const editSessions = useOfficeStore((state) => state.editSessions);
  const fileList = useOfficeStore((state) => state.fileList);
  const imageSuggestions = useMemo(
    () =>
      fileList
        .map((item) => item.path ?? item.name)
        .filter((item) => /\.(?:png|jpe?g)$/i.test(item.toLowerCase())),
    [fileList],
  );
  const fontSuggestions = useMemo(
    () =>
      fileList
        .map((item) => item.path ?? item.name)
        .filter((item) => /\.(?:ttf|otf)$/i.test(item.toLowerCase())),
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
  const [pdfPasswordInput, setPdfPasswordInput] = useState("");
  const pdfPasswordByFileRef = useRef<Map<string, string>>(new Map());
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
  const pdfActiveSession =
    isOfficePreview && selectedFile
      ? (editSessions[selectedFile.id] ?? editSessions[selectedFile.name])
      : undefined;
  const activePdfSession =
    pdfActiveSession?.format === "pdf" &&
    pdfActiveSession.status === "active"
      ? pdfActiveSession
      : null;
  const {
    fields: pdfFormFields,
    values: pdfFormValues,
    handleChange: handlePdfFormFieldChange,
    handleCommit: commitPdfFormField,
    failedFieldPage: pdfFormFailedPage,
    failedFieldName: failedPdfFormFieldName,
    clearFailedFieldPage,
    highlightedField: highlightedPdfFormField,
    missingRequiredFields,
    loadError: pdfFormFieldsError,
    retry: retryPdfFormFields,
  } = usePdfFormFields({
    selectedFile,
    activeSession: activePdfSession,
    ready: state.kind === "ready" && isOfficePreview,
    onError: setPdfInlineError,
  });
  const {
    overlays: pdfOverlays,
    selectedRevisions: selectedOverlayRevisions,
    selectOverlay,
    moveOverlay,
    moveOverlaysBy,
    resizeOverlay,
    rotateOverlay,
    rotateOverlaysBy,
    scaleOverlaysBy,
    scaleOverlaysAroundCenter,
    alignOverlays,
    updateOverlay,
    updateOverlays,
    duplicateOverlay,
    duplicateOverlays,
    deleteOverlay,
    deleteOverlays,
    legacyOverlayIncompatible,
    recoverLegacyOverlaySession,
  } = usePdfOverlayEditing({
    selectedFile,
    activeSession: activePdfSession,
    enabled: state.kind === "ready" && isOfficePreview,
    onError: setPdfInlineError,
  });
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
        const passwordKey = draftRelativePath ?? file.path;
        const password = pdfPasswordByFileRef.current.get(passwordKey);
        const doc = await pdfjs.getDocument({
          data,
          worker: pdfWorker,
          ...(password ? { password } : {}),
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
            ? t(
                "office.pdfPasswordRequired",
                "此 PDF 需要密码或密码不正确，请输入密码后重试",
              )
            : failureKind === "invalid"
              ? t("office.pdfInvalid", "PDF 文件损坏或格式无效")
              : err instanceof Error
                ? err.message
                : String(err);
        setState({ kind: "load-error", message, failureKind });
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
      if (typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ block: "start", behavior: "smooth" });
      }
      setCurrentPage(page);
    },
    [totalPages],
  );

  usePdfFormFieldFocus({
    failedPage: pdfFormFailedPage,
    failedFieldName: failedPdfFormFieldName,
    highlightedField: highlightedPdfFormField,
    containerRef,
    goToPage,
    onHighlightPage: setPdfFocusHighlightPage,
    onClearFailed: clearFailedFieldPage,
  });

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
      ...(pdfFormFields.length > 0
        ? {
            formFields: pdfFormFields.map((field) => ({
              name: field.name,
              type: field.type,
              ...(field.value !== undefined ? { value: field.value } : {}),
              ...(field.options?.length ? { options: field.options } : {}),
              ...(field.required ? { required: true } : {}),
              ...(field.readOnly ? { readOnly: true } : {}),
            })),
          }
        : {}),
      ...(pdfOverlays.length > 0
        ? {
            overlays: pdfOverlays.slice(0, 20).map((overlay) => ({
              revision: overlay.revision,
              action: overlay.action,
              page: overlay.page,
              ...(overlay.text
                ? { text: overlay.text.slice(0, 40) }
                : {}),
            })),
          }
        : {}),
      ...(selectedOverlayRevisions.length > 0
        ? { selectedOverlays: selectedOverlayRevisions }
        : {}),
    });
  }, [
    currentPage,
    isOfficePreview,
    state,
    setPreviewAnchor,
    pdfSelectedText,
    pdfRegionAnchor,
    pdfFormFields,
    pdfOverlays,
    selectedOverlayRevisions,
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
    const passwordKey = draftRelativePath ?? file.path;
    const submitPassword = () => {
      const password = pdfPasswordInput.trim();
      if (!password) return;
      pdfPasswordByFileRef.current.set(passwordKey, password);
      setPdfPasswordInput("");
      retry();
    };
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
          {state.failureKind === "password" ? (
            <div className="flex items-center justify-center gap-2">
              <input
                type="password"
                data-testid="pdf-password-input"
                value={pdfPasswordInput}
                placeholder={t(
                  "office.pdfPasswordPlaceholder",
                  "输入 PDF 打开密码",
                )}
                onChange={(event) => setPdfPasswordInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") submitPassword();
                }}
                className="w-44 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
              />
              <button
                type="button"
                data-testid="pdf-password-submit"
                onClick={submitPassword}
                disabled={!pdfPasswordInput.trim()}
                className="px-3 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors disabled:opacity-50"
              >
                {t("office.pdfPasswordSubmit", "解锁预览")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={retry}
              className="px-3 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors"
            >
              {t("common.retry", "重试")}
            </button>
          )}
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
              {pdfFormFieldsError && (
                <button
                  type="button"
                  data-testid="pdf-form-fields-retry"
                  title={pdfFormFieldsError}
                  onClick={retryPdfFormFields}
                  className="max-w-[180px] truncate rounded border border-red-300 px-1 text-[10px] text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/40"
                >
                  {t("office.pdfFormFieldsRetry", "表单字段读取失败，点击重试")}
                </button>
              )}
              {missingRequiredFields.length > 0 && (
                <button
                  type="button"
                  data-testid="pdf-form-required-missing"
                  title={missingRequiredFields.join(", ")}
                  onClick={() => {
                    const first = missingRequiredFields[0];
                    if (!first) return;
                    const control =
                      containerRef.current?.querySelector<HTMLElement>(
                        `[data-testid="pdf-form-field-control-${first}"]`,
                      );
                    if (typeof control?.scrollIntoView === "function") {
                      control.scrollIntoView({
                        block: "center",
                        behavior: "smooth",
                      });
                    }
                    control?.focus?.();
                  }}
                  className="max-w-[180px] truncate rounded border border-amber-300 px-1 text-[10px] text-amber-600 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-400 dark:hover:bg-amber-950/40"
                >
                  {t(
                    "office.pdfFormRequiredMissing",
                    "还有 {{count}} 个必填字段未填写",
                    { count: missingRequiredFields.length },
                  )}
                </button>
              )}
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
              {legacyOverlayIncompatible && (
                <button
                  type="button"
                  data-testid="pdf-overlay-rebase"
                  title={t(
                    "office.pdfOverlayRebaseHint",
                    "旧叠加内容将保留在草稿中，新叠加可继续编辑",
                  )}
                  onClick={() => void recoverLegacyOverlaySession()}
                  className="rounded border border-amber-400 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
                >
                  {t(
                    "office.pdfOverlayRebase",
                    "基于当前草稿重建会话",
                  )}
                </button>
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
          data-pdf-preview-root=""
          className="min-h-0 min-w-0 flex-1 overflow-auto p-3 bg-gray-100 dark:bg-neutral-950 office-preview-scroll"
        >
          {selectedOverlayRevisions.length > 0 &&
            (() => {
              const selectedOverlays = pdfOverlays.filter((item) =>
                selectedOverlayRevisions.includes(item.revision),
              );
              if (selectedOverlays.length === 0) return null;
              return (
                <div className="pointer-events-none sticky top-0 z-30 mb-2 flex justify-center">
                  {selectedOverlays.length === 1 ? (
                    <PdfOverlayInspector
                      overlay={selectedOverlays[0]!}
                      imageSuggestions={imageSuggestions}
                      fontSuggestions={fontSuggestions}
                      onUpdate={(patch) =>
                        void updateOverlay(
                          selectedOverlays[0]!.revision,
                          patch,
                        )
                      }
                      onDuplicate={() =>
                        void duplicateOverlay(selectedOverlays[0]!.revision)
                      }
                    />
                  ) : (
                    <PdfOverlayMultiInspector
                      overlays={selectedOverlays}
                      onUpdate={(patch) =>
                        void updateOverlays(
                          selectedOverlayRevisions,
                          patch,
                        )
                      }
                      onRotate={(delta) =>
                        void rotateOverlaysBy(
                          selectedOverlayRevisions,
                          delta,
                        )
                      }
                      onScale={(factor) =>
                        void scaleOverlaysBy(
                          selectedOverlayRevisions,
                          factor,
                        )
                      }
                      onAlign={(mode) =>
                        void alignOverlays(
                          selectedOverlayRevisions,
                          mode,
                        )
                      }
                      onDuplicate={() =>
                        void duplicateOverlays(selectedOverlayRevisions)
                      }
                      onDelete={() =>
                        void deleteOverlays(selectedOverlayRevisions)
                      }
                    />
                  )}
                </div>
              );
            })()}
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
                formFields={pdfFormFields}
                formValues={pdfFormValues}
                highlightedFormField={highlightedPdfFormField}
                onFormFieldChange={handlePdfFormFieldChange}
                onFormFieldCommit={(name, value) =>
                  void commitPdfFormField(name, value)
                }
                overlays={pdfOverlays}
                selectedOverlayRevisions={selectedOverlayRevisions}
                onSelectOverlay={selectOverlay}
                onMoveOverlay={(revision, x, y) =>
                  void moveOverlay(revision, x, y)
                }
                onMoveGroupOverlay={(revisions, dx, dy) =>
                  void moveOverlaysBy(revisions, dx, dy)
                }
                onResizeOverlay={(revision, width, height) =>
                  void resizeOverlay(revision, width, height)
                }
                onResizeGroupOverlay={(revisions, factor) =>
                  void scaleOverlaysAroundCenter(revisions, factor)
                }
                onRotateOverlay={(revision, rotation) =>
                  void rotateOverlay(revision, rotation)
                }
                onRotateGroupOverlay={(revisions, delta) =>
                  void rotateOverlaysBy(revisions, delta)
                }
                onDeleteOverlay={(revision) =>
                  void deleteOverlay(revision)
                }
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
