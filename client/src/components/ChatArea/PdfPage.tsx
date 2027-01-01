import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  applySearchHighlights,
  type SearchMatchOptions,
} from "./pdfSearch";
import { DEFAULT_SEARCH_MATCH_OPTIONS } from "./SearchOptionToggles";
import { computePdfRasterScale } from "./pdfPreviewLayout";
import {
  PdfInlineOverlayEditor,
  type PdfInlineTextEdit,
  type PdfInlineTool,
} from "./PdfInlineOverlayEditor";
import {
  PdfFormOverlayLayer,
  type PdfFormFieldValue,
  type PdfPageViewport,
} from "./PdfFormOverlayLayer";
import { PdfOverlayLayer } from "./PdfOverlayLayer";
import { handleClientError } from "../../utils/handleError";
import type {
  OfficePdfFormField,
  OfficePdfOverlayInfo,
} from "../../types/office";

function scrollActiveMatchIntoView(container: HTMLElement | null): void {
  const active = container?.querySelector<HTMLElement>(
    "mark.pdf-search-mark-active",
  );
  active?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export interface PdfPageProps {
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
  formFields?: OfficePdfFormField[];
  formValues?: Record<string, PdfFormFieldValue>;
  highlightedFormField?: string | null;
  onFormFieldChange?: (name: string, value: PdfFormFieldValue) => void;
  onFormFieldCommit?: (name: string, value: PdfFormFieldValue) => void;
  overlays?: OfficePdfOverlayInfo[];
  selectedOverlayRevisions?: number[];
  onSelectOverlay?: (revision: number, additive?: boolean) => void;
  onMoveOverlay?: (revision: number, x: number, y: number) => void;
  onMoveGroupOverlay?: (revisions: number[], dx: number, dy: number) => void;
  onResizeOverlay?: (revision: number, width: number, height: number) => void;
  onResizeGroupOverlay?: (revisions: number[], factor: number) => void;
  onRotateOverlay?: (revision: number, rotation: number) => void;
  onRotateGroupOverlay?: (revisions: number[], delta: number) => void;
  onDeleteOverlay?: (revision: number) => void;
}

export function PdfPage({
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
  formFields = [],
  formValues = {},
  highlightedFormField = null,
  onFormFieldChange,
  onFormFieldCommit,
  overlays = [],
  selectedOverlayRevisions = [],
  onSelectOverlay,
  onMoveOverlay,
  onMoveGroupOverlay,
  onResizeOverlay,
  onResizeGroupOverlay,
  onRotateOverlay,
  onRotateGroupOverlay,
  onDeleteOverlay,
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
  const [pageBaseViewport, setPageBaseViewport] =
    useState<PdfPageViewport | null>(null);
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
      setPageBaseViewport((prev) => {
        const transform = Array.isArray(unscaled.transform)
          ? unscaled.transform
          : [];
        const sameTransform =
          prev &&
          prev.transform.length === transform.length &&
          prev.transform.every((value, index) => value === transform[index]);
        return prev &&
          prev.width === unscaled.width &&
          prev.height === unscaled.height &&
          sameTransform
          ? prev
          : {
              width: unscaled.width,
              height: unscaled.height,
              transform: [...transform],
            };
      });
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
          <PdfOverlayLayer
            pageNumber={pageNumber}
            pageViewport={pageBaseViewport}
            pageCssWidth={width}
            overlays={overlays}
            selectedRevisions={selectedOverlayRevisions}
            onSelect={onSelectOverlay}
            onMoveCommit={onMoveOverlay}
            onMoveGroupCommit={onMoveGroupOverlay}
            onResizeCommit={onResizeOverlay}
            onResizeGroupCommit={onResizeGroupOverlay}
            onRotateCommit={onRotateOverlay}
            onRotateGroupCommit={onRotateGroupOverlay}
            onDelete={onDeleteOverlay}
          />
          <PdfFormOverlayLayer
            pageNumber={pageNumber}
            pageViewport={pageBaseViewport}
            fields={formFields}
            values={formValues}
            highlightedField={highlightedFormField}
            onChange={(name, value) => onFormFieldChange?.(name, value)}
            onCommit={(name, value) => onFormFieldCommit?.(name, value)}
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
            <PdfInlineOverlayEditor
              textEdit={textEdit}
              imageSuggestions={imageSuggestions}
              onTextEditChange={onTextEditChange}
              onTextEditSave={onTextEditSave}
              onTextEditCancel={onTextEditCancel}
            />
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
