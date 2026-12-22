/**
 * PptxRenderer — .pptx 幻灯片预览（主舞台 + 缩略图导航 + 键盘翻页）
 * 使用 pptx-viewer 的 loadPresentation + getThumbnails 生成 SVG，清洗后展示。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { markStart } from "../../../../hooks/usePerformanceMarks";
import {
  inlinePptxBlobImages,
  normalizePptxForPreview,
} from "../../../../utils/pptxPreviewNormalize";
import { sanitizePptxSvg } from "./purifyConfig";
import {
  loadOfficeFileBytes,
  type OfficeRendererSource,
} from "./officeRendererSource";
import { handleClientError } from "../../../../utils/handleError";
import { extractPptxNotes } from "../../../../utils/pptxNotes";
import { resolvePptxKeyAction } from "../pptxKeyNav";

const SLIDE_SEPARATOR = "|||PPTX_SLIDE|||";

interface PptxRendererProps {
  file: FileInfo;
  /** 自定义二进制来源（聊天文件面板按绝对路径读取）；提供后不读写办公预览缓存 */
  source?: OfficeRendererSource;
}

export function PptxRenderer({ file, source }: PptxRendererProps) {
  const { t } = useTranslation();
  const { previewCache, addToCache, setPreviewState } = useOfficeStore();
  const useOfficeCache = !source;
  const [thumbnails, setThumbnails] = useState<string[] | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [notes, setNotes] = useState<string[]>([]);
  const [notesOpen, setNotesOpen] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    /** 用于 cleanup 释放 blob URL 资源 */
    let presentation: Awaited<
      ReturnType<typeof import("pptx-viewer").loadPresentation>
    > | null = null;

    setThumbnails(null);
    setActiveIndex(0);
    setNotes([]);
    setNotesOpen(false);
    setError(null);
    setLoading(true);
    if (useOfficeCache) setPreviewState("loading");

    async function load() {
      try {
        // 先查缓存
        const cached = useOfficeCache ? previewCache[file.id] : undefined;
        if (cached && cached.mtime === file.mtime) {
          if (cancelled) return;
          if (cached.data) {
            try {
              const parsed: unknown = JSON.parse(cached.data);
              if (
                Array.isArray(parsed) &&
                parsed.every((item) => typeof item === "string")
              ) {
                setNotes(parsed);
              }
            } catch {
              // @ignore-catch — 缓存中的备注数据非合法 JSON 时视为无备注
            }
          }
          setThumbnails(cached.html.split(SLIDE_SEPARATOR));
          setLoading(false);
          setPreviewState("success");
          return;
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
            // 先把 blob: 图片内联为 data URI：cleanup() 会 revoke blob URL，缓存后再打开会丢图
            const inlined = await inlinePptxBlobImages(raw);
            // R6 修复：SVG 经 DOMPurify 白名单清洗（需保留 foreignObject 内的文本/表格，
            // 并继续过滤事件属性/外链）。裸插 dangerouslySetInnerHTML 即 XSS。
            return sanitizePptxSvg(inlined);
          }),
        );

        // 用分隔符合并存入缓存（备注 JSON 放 data，缓存命中时仍可展示）
        if (useOfficeCache) {
          addToCache(
            file.id,
            svgStrings.join(SLIDE_SEPARATOR),
            file.mtime,
            JSON.stringify(slideNotes),
          );
        }

        if (cancelled) return;
        setThumbnails(svgStrings);
        setNotes(slideNotes);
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

  const goToSlide = useCallback(
    (index: number) => {
      const max = Math.max(0, slideCount - 1);
      setActiveIndex(Math.min(max, Math.max(0, index)));
    },
    [slideCount],
  );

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
      if (action === "prev") goToSlide(activeIndex - 1);
      else if (action === "next") goToSlide(activeIndex + 1);
      else if (action === "first") goToSlide(0);
      else goToSlide(slideCount - 1);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [activeIndex, goToSlide, presenting, slideCount]);

  /** 缩略图栏跟随当前页滚动 */
  useEffect(() => {
    const thumb = document.querySelector<HTMLElement>(
      `[data-slide-thumb="${activeIndex}"]`,
    );
    thumb?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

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

  const currentSlide = thumbnails[activeIndex] ?? thumbnails[0]!;
  const currentNote = notes[activeIndex] ?? "";
  const hasNotes = notes.some((note) => note.trim().length > 0);

  return (
    <div
      ref={rootRef}
      className={`h-full flex flex-col ${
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
                  aria-label={t("office.pptxPageIndex", "第 {{index}} 页", {
                    index: i + 1,
                  })}
                  aria-current={active ? "true" : undefined}
                  onClick={() => goToSlide(i)}
                  className={`block w-full overflow-hidden rounded border bg-white text-left transition-shadow ${
                    active
                      ? "border-blue-500 ring-2 ring-blue-400"
                      : "border-gray-200 hover:border-blue-300 dark:border-gray-700"
                  }`}
                >
                  <span className="block border-b border-gray-100 px-1.5 py-0.5 text-[10px] text-gray-400">
                    {i + 1}
                  </span>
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
              if (presenting) goToSlide(activeIndex + 1);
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
              onClick={() => goToSlide(activeIndex - 1)}
              disabled={activeIndex <= 0}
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
              onClick={() => goToSlide(activeIndex + 1)}
              disabled={activeIndex >= slideCount - 1}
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
