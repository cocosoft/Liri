/**
 * PdfPreview — 客户端 PDF 预览（对标 dsh / deepseek-harness）
 *
 * 通过 /api/file/stream 获取二进制，前端用 pdfjs-dist 逐页渲染到 canvas：
 * - 页面按容器宽度自适应缩放；
 * - 懒渲染：仅当页面进入视口附近时绘制，长文档不一次性占满内存；
 * - 与 OfficePreview 同风格加载 / 错误态。
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import type { FilePreview } from "../../types";

interface PdfPreviewProps {
  file: FilePreview;
}

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; doc: PDFDocumentProxy }
  | { kind: "load-error"; message: string };

/** 页面渲染宽度下限（窄面板下仍保证可读） */
const MIN_PAGE_WIDTH = 240;

export default function PdfPreview({ file }: PdfPreviewProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [pageWidth, setPageWidth] = useState(0);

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

        const availableWidth = containerRef.current?.clientWidth ?? 640;
        setPageWidth(Math.max(availableWidth - 32, MIN_PAGE_WIDTH));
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
  }, [file.path, t]);

  if (state.kind === "loading") {
    return (
      <div
        ref={containerRef}
        className="flex-1 overflow-auto p-4 bg-gray-100 dark:bg-gray-950"
      >
        <div className="flex flex-col items-center gap-4">
          {[0, 1].map((index) => (
            <div
              key={index}
              className="w-full max-w-md h-80 bg-white dark:bg-gray-800 rounded shadow-sm animate-pulse"
            />
          ))}
          <p className="text-xs text-gray-400 dark:text-gray-500">
            {t("common.loading")}
          </p>
        </div>
      </div>
    );
  }

  if (state.kind === "load-error") {
    return (
      <div
        ref={containerRef}
        className="flex-1 flex items-center justify-center p-8"
      >
        <div className="text-center">
          <p className="text-sm text-red-500 dark:text-red-400 mb-2">
            {t("chat.previewRenderFailed", "预览渲染失败")}
          </p>
          <p className="text-xs text-gray-400 dark:text-gray-500">
            {state.message}
          </p>
        </div>
      </div>
    );
  }

  const { doc } = state;
  const pageNumbers = Array.from({ length: doc.numPages }, (_, i) => i + 1);

  return (
    <div
      ref={containerRef}
      className="flex-1 overflow-auto p-4 bg-gray-100 dark:bg-gray-950"
    >
      <div className="flex flex-col items-center gap-4">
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
    setStatus("rendering");
    setError(null);

    async function render() {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;

        const unscaled = page.getViewport({ scale: 1 });
        const cssScale = Math.max(width, MIN_PAGE_WIDTH) / unscaled.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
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
    };
  }, [doc, pageNumber, width, t, visible]);

  return (
    <div
      ref={hostRef}
      className="w-full flex justify-center"
      data-pdf-page={pageNumber}
    >
      {status === "render-error" ? (
        <div className="w-full max-w-md p-6 text-center bg-white dark:bg-gray-900 rounded shadow-sm">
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
        <canvas
          ref={canvasRef}
          className="block bg-white rounded shadow-sm"
          style={{
            width: "100%",
            maxWidth: `${width}px`,
            height: "auto",
            display: status === "ready" ? "block" : "none",
          }}
          aria-label={`PDF ${pageNumber}`}
        />
      )}
      {status !== "ready" && status !== "render-error" && (
        <div className="w-full max-w-md h-80 bg-white dark:bg-gray-800 rounded shadow-sm animate-pulse" />
      )}
    </div>
  );
}
