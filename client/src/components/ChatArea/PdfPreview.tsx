/**
 * PdfPreview — 客户端 PDF 预览（对标 dsh / deepseek-harness）
 *
 * 通过 /api/file/stream 获取二进制，前端用 pdfjs-dist 逐页渲染到 canvas：
 * - Fit width 基准随容器 resize 重算；contentZoom（100 = 适应宽度）按比例放大页面，
 *   并按 devicePixelRatio 重新栅格化，缩放后保持清晰；
 * - 懒渲染：仅当页面进入视口附近时绘制，长文档不一次性占满内存；
 * - 纸张背景 / 阴影 / 12px 页间距 / 页数计数 / 加载与错误重试态。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import type { FilePreview } from "../../types";

interface PdfPreviewProps {
  file: FilePreview;
  /** 缩放百分比（100 = 适应宽度；由办公模块工具栏传入，聊天面板默认 100） */
  contentZoom?: number;
}

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; doc: PDFDocumentProxy }
  | { kind: "load-error"; message: string };

/** 页面渲染宽度下限（窄面板下仍保证可读） */
const MIN_PAGE_WIDTH = 240;
/** 容器左右内边距总和（与 p-3 的 12px×2 对齐） */
const PAGE_INSET = 24;

/** 计算 PDF 页面渲染宽度：容器可用宽度 × 缩放比例，且不低于下限 */
export function computePdfPageWidth(
  containerWidth: number,
  contentZoom: number,
): number {
  const available = Math.max(containerWidth || 640, 320) - PAGE_INSET;
  const base = Math.max(MIN_PAGE_WIDTH, available);
  const zoom = Number.isFinite(contentZoom) && contentZoom > 0 ? contentZoom : 100;
  return Math.max(60, Math.round(base * (zoom / 100)));
}

export default function PdfPreview({
  file,
  contentZoom = 100,
}: PdfPreviewProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [containerWidth, setContainerWidth] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);

  const retry = useCallback(() => setReloadTick((v) => v + 1), []);

  useEffect(() => {
    let cancelled = false;
    docRef.current = null;
    setState({ kind: "loading" });

    async function load() {
      try {
        const blobRes = await http.get<Blob>(
          `/api/file/stream?path=${encodeURIComponent(file.path)}`,
          { responseType: "blob" },
        );
        if (blobRes.ok === false) {
          throw new Error(
            blobRes.error?.message || t("chat.fileLoadFailed", "文件加载失败"),
          );
        }
        const data = new Uint8Array(await (blobRes.data as Blob).arrayBuffer());
        if (cancelled) return;

        const [pdfjs, worker] = await Promise.all([
          import("pdfjs-dist/legacy/build/pdf.mjs"),
          import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
        ]);
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

        const doc = await pdfjs.getDocument({ data }).promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        docRef.current = doc;
        setState({ kind: "ready", doc });
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:PdfPreview",
          action: "render",
        });
        setState({
          kind: "load-error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    void load();
    return () => {
      cancelled = true;
      const doc = docRef.current;
      docRef.current = null;
      void doc?.destroy();
    };
  }, [file.path, t, reloadTick]);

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
  const pageWidth = computePdfPageWidth(containerWidth, contentZoom);

  return (
    <div
      ref={containerRef}
      className="flex-1 overflow-auto p-3 bg-gray-100 dark:bg-neutral-950 office-preview-scroll"
    >
      <div className="flex flex-col items-center gap-3">
        <span
          className="self-end text-[11px] text-gray-500 dark:text-gray-400"
          data-testid="pdf-page-count"
        >
          {t("office.pdfPageCount", "共 {{count}} 页", {
            count: doc.numPages,
          })}
        </span>
        {pageNumbers.map((pageNumber) => (
          <PdfPage
            key={pageNumber}
            doc={doc}
            pageNumber={pageNumber}
            width={pageWidth}
          />
        ))}
      </div>
    </div>
  );
}

interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  width: number;
}

function PdfPage({ doc, pageNumber, width }: PdfPageProps) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [status, setStatus] = useState<
    "unrendered" | "rendering" | "ready" | "render-error"
  >("unrendered");
  const [error, setError] = useState<string | null>(null);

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
    setStatus("rendering");
    setError(null);

    async function render() {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;

        const unscaled = page.getViewport({ scale: 1 });
        const cssScale = Math.max(1, width) / unscaled.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssViewport = page.getViewport({ scale: cssScale });
        const viewport = page.getViewport({ scale: cssScale * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const context = canvas.getContext("2d");
        if (!context) {
          throw new Error(t("chat.previewRenderFailed", "预览渲染失败"));
        }

        const task = page.render({
          canvas,
          canvasContext: context,
          viewport,
        });
        cancelRender = () => task.cancel();
        await task.promise;
        cancelRender = null;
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
          } catch (err) {
            if (!cancelled) {
              handleClientError(err, {
                module: "components:chat:PdfPreview",
                action: "renderTextLayer",
              });
            }
          }
        }
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:PdfPreview",
          action: "renderPage",
        });
        setError(err instanceof Error ? err.message : String(err));
        setStatus("render-error");
      }
    }

    void render();
    return () => {
      cancelled = true;
      cancelRender?.();
      textLayer?.cancel?.();
      const div = textLayerRef.current;
      if (div) div.innerHTML = "";
    };
  }, [doc, pageNumber, width, t, visible]);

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
        </div>
      ) : (
        <div className="relative" style={{ width: `${width}px` }}>
          <canvas
            ref={canvasRef}
            className="block w-full bg-white shadow-sm ring-1 ring-black/5"
            style={{
              height: "auto",
              display: status === "ready" ? "block" : "none",
            }}
            aria-label={`PDF ${pageNumber}`}
          />
          <div ref={textLayerRef} className="pdf-text-layer" />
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
