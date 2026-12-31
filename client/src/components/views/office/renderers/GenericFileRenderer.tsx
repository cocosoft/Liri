/**
 * GenericFileRenderer — 非 Office 文件的通用预览渲染器
 *
 * 复用 chat 文件面板的 FilePreviewContent（json / yaml / 代码 / 文本 /
 * 图片 / 音视频 / HTML / PDF / 不支持格式）；markdown 额外展示可见渲染状态
 * （加载中 / 渲染中 / 已渲染 / 部分降级 / 失败），与 chat 面板保持同一套渲染能力。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent,
} from "react";
import { useTranslation } from "react-i18next";
import FilePreviewContent from "../../../ChatArea/FilePreviewContent";
import MarkdownRenderer, {
  type MarkdownRenderStatus,
} from "../../../ChatArea/MarkdownRenderer";
import { buildFilePreview, inferFileType } from "../../../../stores/chat";
import type { FileInfo } from "../../../../stores/officeStore";
import type { FilePreview } from "../../../../types";
import { parseMarkdownFrontmatter } from "../markdownFrontmatter";
import MarkdownFrontmatterView from "../../../ChatArea/markdown/MarkdownFrontmatterView";
import {
  parseMarkdownHeadings,
  pickActiveMarkdownHeading,
} from "../markdownOutline";
import { usePreviewFindShortcut } from "../../../../hooks/usePreviewFindShortcut";
import {
  isPreviewScrolledToBottom,
  usePreviewPaging,
} from "../../../../hooks/usePreviewPaging";
import PreviewLoadMoreBar from "../../../ChatArea/PreviewLoadMoreBar";
import CodePreview from "../../../ChatArea/CodePreview";
import {
  applySearchHighlights,
  findMatchOffsets,
  hasValidSearchPattern,
} from "../../../ChatArea/pdfSearch";
import SearchOptionToggles, {
  DEFAULT_SEARCH_MATCH_OPTIONS,
  type SearchMatchOptionsState,
} from "../../../ChatArea/SearchOptionToggles";

interface GenericFileRendererProps {
  file: FileInfo;
  /** PDF/图片缩放百分比（100 = 适应宽度） */
  contentZoom?: number;
  /** Ctrl/Cmd + 滚轮缩放回调（办公模块工具栏缩放） */
  onContentZoomChange?: (zoom: number) => void;
  /** 共享草稿相对路径（PDF 草稿预览） */
  draftRelativePath?: string;
  /** 草稿 revision：变化时原地重载草稿并保留视图位置 */
  draftRevision?: number;
}

type MarkdownViewStatus = "loading" | MarkdownRenderStatus | "render-error";

const MD_STATUS_META: Record<
  MarkdownViewStatus,
  { key: string; dot: string; text: string }
> = {
  loading: {
    key: "office.mdStatusLoading",
    dot: "bg-blue-400 animate-pulse",
    text: "text-blue-600 dark:text-blue-400",
  },
  rendering: {
    key: "office.mdStatusRendering",
    dot: "bg-blue-500 animate-pulse",
    text: "text-blue-600 dark:text-blue-400",
  },
  rendered: {
    key: "office.mdStatusRendered",
    dot: "bg-green-500",
    text: "text-green-600 dark:text-green-400",
  },
  degraded: {
    key: "office.mdStatusDegraded",
    dot: "bg-amber-500",
    text: "text-amber-600 dark:text-amber-400",
  },
  "render-error": {
    key: "office.mdStatusFailed",
    dot: "bg-red-500",
    text: "text-red-600 dark:text-red-400",
  },
};

export function GenericFileRenderer({
  file,
  contentZoom,
  onContentZoomChange,
  draftRelativePath,
  draftRevision,
}: GenericFileRendererProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mdStatus, setMdStatus] = useState<MarkdownViewStatus>("loading");
  const [reloadTick, setReloadTick] = useState(0);
  const isMarkdown = inferFileType(file.name) === "markdown";
  const paging = usePreviewPaging({
    path: preview?.path ?? file.path ?? "",
    content: preview?.content ?? "",
    truncated: preview?.truncated,
    nextOffset: preview?.nextOffset,
  });
  const parsedMarkdown = useMemo(
    () => parseMarkdownFrontmatter(paging.content),
    [paging.content],
  );
  const markdownHeadings = useMemo(
    () =>
      isMarkdown ? parseMarkdownHeadings(parsedMarkdown.body) : [],
    [isMarkdown, parsedMarkdown.body],
  );
  const markdownBodyRef = useRef<HTMLDivElement>(null);
  const markdownScrollRef = useRef<HTMLDivElement>(null);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState<number | null>(
    null,
  );
  const [mdSourceView, setMdSourceView] = useState(false);
  const [mdSearchOpen, setMdSearchOpen] = useState(false);
  const [mdSearchQuery, setMdSearchQuery] = useState("");
  const [mdSearchOptions, setMdSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [mdActiveMatch, setMdActiveMatch] = useState(-1);
  const [mdMatchCount, setMdMatchCount] = useState(0);
  const mdSearchInputRef = useRef<HTMLInputElement>(null);
  const openMarkdownSearch = useCallback(() => setMdSearchOpen(true), []);
  usePreviewFindShortcut(
    isMarkdown && !mdSourceView,
    mdSearchInputRef,
    openMarkdownSearch,
  );

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setError(null);
    setMdStatus("loading");
    setActiveHeadingIndex(null);
    setMdSourceView(false);
    setMdSearchOpen(false);
    setMdSearchQuery("");
    setMdSearchOptions(DEFAULT_SEARCH_MATCH_OPTIONS);
    setMdActiveMatch(-1);
    setMdMatchCount(0);

    if (!file.path) {
      setError(t("office.previewPathMissing", "缺少文件路径，无法预览"));
      setMdStatus("render-error");
      return;
    }

    buildFilePreview(file.path)
      .then((result) => {
        if (cancelled) return;
        if (result.type === "markdown") setMdStatus("rendering");
        setPreview(result);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setMdStatus("render-error");
      });

    return () => {
      cancelled = true;
    };
  }, [file.path, file.name, t, reloadTick]);

  const retry = () => setReloadTick((v) => v + 1);

  const handleMarkdownScroll = (event: UIEvent<HTMLDivElement>) => {
    if (
      paging.nextOffset === null ||
      paging.loadingMore ||
      paging.failed ||
      !isPreviewScrolledToBottom(event.currentTarget)
    ) {
      return;
    }
    void paging.loadMore();
  };

  const scrollToMarkdownHeading = (index: number) => {
    const container = markdownBodyRef.current;
    if (!container) return;
    const node = container.querySelectorAll<HTMLElement>(
      "h1, h2, h3, h4, h5, h6",
    )[index];
    if (!node) return;
    setActiveHeadingIndex(index);
    node.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  const mdSearchReady =
    !mdSourceView && (mdStatus === "rendered" || mdStatus === "degraded");

  /** Markdown 大纲：跟随滚动位置高亮当前所在标题 */
  useEffect(() => {
    if (!isMarkdown || markdownHeadings.length === 0 || !mdSearchReady) return;
    const scrollEl = markdownScrollRef.current;
    const body = markdownBodyRef.current;
    if (!scrollEl || !body) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const box = scrollEl.getBoundingClientRect();
      const nodes = body.querySelectorAll<HTMLElement>(
        "h1, h2, h3, h4, h5, h6",
      );
      const tops = markdownHeadings.map((heading) => {
        const rect = nodes[heading.index]?.getBoundingClientRect();
        return rect ? rect.top - box.top : Number.POSITIVE_INFINITY;
      });
      setActiveHeadingIndex(pickActiveMarkdownHeading(tops, 0));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [
    isMarkdown,
    markdownHeadings,
    mdSearchReady,
    preview?.path,
    parsedMarkdown.body,
  ]);

  /** Markdown 搜索：渲染完成后统计全文命中并重置当前命中项 */
  useEffect(() => {
    if (!isMarkdown || !mdSearchOpen) return;
    const body = markdownBodyRef.current;
    const query = mdSearchQuery.trim();
    if (!query) {
      setMdMatchCount(0);
      setMdActiveMatch(-1);
      return;
    }
    if (!body || !mdSearchReady) return;
    const count = findMatchOffsets(
      body.textContent ?? "",
      query,
      mdSearchOptions,
    ).length;
    setMdMatchCount(count);
    setMdActiveMatch(count > 0 ? 0 : -1);
  }, [
    isMarkdown,
    mdSearchOpen,
    mdSearchQuery,
    mdSearchOptions,
    mdSearchReady,
    preview?.path,
    parsedMarkdown.body,
  ]);

  /** Markdown 搜索：应用高亮并将当前命中滚动到视口居中 */
  useEffect(() => {
    if (!isMarkdown || mdSourceView) return;
    const body = markdownBodyRef.current;
    if (!body) return;
    applySearchHighlights(body, mdSearchQuery, mdActiveMatch, mdSearchOptions);
    if (mdSearchQuery.trim() && mdActiveMatch >= 0) {
      body
        .querySelector<HTMLElement>("mark.pdf-search-mark-active")
        ?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }
  }, [
    isMarkdown,
    mdSourceView,
    mdSearchQuery,
    mdActiveMatch,
    mdSearchOptions,
    mdSearchReady,
    preview?.path,
    parsedMarkdown.body,
  ]);

  const stepMarkdownMatch = (delta: number) => {
    if (mdMatchCount === 0) return;
    setMdActiveMatch((prev) => {
      const base = prev < 0 ? (delta > 0 ? -1 : 0) : prev;
      return (((base + delta) % mdMatchCount) + mdMatchCount) % mdMatchCount;
    });
  };

  const closeMarkdownSearch = () => {
    setMdSearchOpen(false);
    setMdSearchQuery("");
    setMdActiveMatch(-1);
    setMdMatchCount(0);
  };

  const mdSearchNavClass =
    "flex h-5 w-5 items-center justify-center rounded border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-40";

  const mdRegexInvalid =
    mdSearchQuery.trim() !== "" &&
    mdSearchOptions.regex &&
    !hasValidSearchPattern(mdSearchQuery, mdSearchOptions);

  // markdown：展示可见渲染状态栏（含 mermaid 等异步渲染进度）与标题大纲
  if (isMarkdown) {
    const meta = MD_STATUS_META[mdStatus];
    return (
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
          <div className="flex items-center gap-2">
            <span
              className={`h-2 w-2 rounded-full ${meta.dot}`}
              aria-hidden="true"
            />
            <span
              className={meta.text}
              role="status"
              aria-live="polite"
              data-markdown-status={mdStatus}
            >
              {t(meta.key)}
            </span>
          </div>
          <div className="flex items-center gap-1">
            {preview && (
              <>
                <button
                  type="button"
                  data-testid="md-view-preview"
                  aria-pressed={!mdSourceView}
                  onClick={() => setMdSourceView(false)}
                  className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                    !mdSourceView
                      ? "bg-blue-600 text-white"
                      : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  {t("office.markdownViewPreview", "预览")}
                </button>
                <button
                  type="button"
                  data-testid="md-view-source"
                  aria-pressed={mdSourceView}
                  onClick={() => {
                    setMdSourceView(true);
                    closeMarkdownSearch();
                  }}
                  className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                    mdSourceView
                      ? "bg-blue-600 text-white"
                      : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  {t("office.markdownViewSource", "源码")}
                </button>
                <span className="mx-0.5 text-gray-300 dark:text-gray-600">|</span>
              </>
            )}
            {!mdSourceView && (mdSearchOpen ? (
              <>
                <input
                  ref={mdSearchInputRef}
                  autoFocus
                  type="search"
                  value={mdSearchQuery}
                  onChange={(event) => setMdSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      stepMarkdownMatch(event.shiftKey ? -1 : 1);
                    } else if (event.key === "Escape") {
                      closeMarkdownSearch();
                    }
                  }}
                  placeholder={t(
                    "office.markdownSearchPlaceholder",
                    "在文档中搜索",
                  )}
                  aria-label={t(
                    "office.markdownSearchPlaceholder",
                    "在文档中搜索",
                  )}
                  data-testid="md-search-input"
                  className="h-6 w-36 rounded border border-gray-300 px-2 text-xs text-gray-700 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-200"
                />
                <SearchOptionToggles
                  value={mdSearchOptions}
                  onChange={(next) => {
                    setMdSearchOptions(next);
                    setMdActiveMatch(mdSearchQuery.trim() ? 0 : -1);
                  }}
                  testIdPrefix="md-search"
                />
                <span
                  data-testid="md-search-count"
                  className="min-w-[44px] text-center text-[11px] text-gray-500 dark:text-gray-400"
                >
                  {mdSearchQuery.trim()
                    ? mdRegexInvalid
                      ? t("office.codeSearchInvalidRegex", "正则表达式无效")
                      : mdMatchCount > 0
                        ? t(
                            "office.markdownSearchPosition",
                            "{{current}} / {{total}}",
                            { current: mdActiveMatch + 1, total: mdMatchCount },
                          )
                        : t("office.markdownSearchNoResult", "无结果")
                    : ""}
                </span>
                {mdSearchQuery.trim() && paging.nextOffset !== null && (
                  <span
                    data-testid="md-search-partial"
                    title={t(
                      "office.codeSearchPartialHint",
                      "仅搜索已加载内容",
                    )}
                    className="text-[10px] text-amber-600 dark:text-amber-400"
                  >
                    {t("office.codeSearchPartialHint", "仅搜索已加载内容")}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => stepMarkdownMatch(-1)}
                  disabled={mdMatchCount === 0}
                  aria-label={t("office.markdownSearchPrev", "上一个匹配")}
                  className={mdSearchNavClass}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 15l7-7 7 7" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => stepMarkdownMatch(1)}
                  disabled={mdMatchCount === 0}
                  aria-label={t("office.markdownSearchNext", "下一个匹配")}
                  className={mdSearchNavClass}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={closeMarkdownSearch}
                  aria-label={t("common.close", "关闭")}
                  className={mdSearchNavClass}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </>
            ) : (
              <button
                type="button"
                data-testid="md-search-toggle"
                onClick={() => setMdSearchOpen(true)}
                title={t("office.markdownSearch", "搜索")}
                aria-label={t("office.markdownSearch", "搜索")}
                className="flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-500 hover:bg-gray-100 dark:border-neutral-600 dark:text-gray-300 dark:hover:bg-neutral-800"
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
            ))}
          </div>
        </div>
        <div className="flex min-h-0 flex-1">
          {!mdSourceView && markdownHeadings.length >= 2 && (
            <aside
              data-testid="md-outline"
              aria-label={t("office.markdownOutline", "文档大纲")}
              className="office-preview-scroll hidden w-52 shrink-0 overflow-auto border-r border-gray-200 bg-gray-50 px-2 py-3 text-xs dark:border-neutral-700 dark:bg-neutral-900 md:block"
            >
              <p className="mb-2 px-1 font-medium text-gray-500 dark:text-gray-400">
                {t("office.markdownOutline", "文档大纲")}
              </p>
              <nav className="space-y-0.5">
                {markdownHeadings.map((heading) => {
                  const active = activeHeadingIndex === heading.index;
                  return (
                    <button
                      key={heading.index}
                      type="button"
                      aria-current={active ? "true" : undefined}
                      onClick={() => scrollToMarkdownHeading(heading.index)}
                      title={heading.text}
                      style={{
                        paddingLeft: `${(heading.level - 1) * 10 + 6}px`,
                      }}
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
            ref={markdownScrollRef}
            data-testid="preview-scroll"
            onScroll={handleMarkdownScroll}
            className={`max-w-none min-w-0 flex-1 ${
              mdSourceView ? "min-h-0" : "overflow-auto p-4"
            }`}
          >
            {mdSourceView && preview ? (
              <div className="h-full min-h-0">
                <CodePreview
                  key={preview.path}
                  code={paging.content}
                  filePath={preview.path}
                  language={preview.language || "markdown"}
                  partial={paging.nextOffset !== null}
                  onReachBottom={() => {
                    if (
                      paging.nextOffset !== null &&
                      !paging.loadingMore &&
                      !paging.failed
                    ) {
                      void paging.loadMore();
                    }
                  }}
                />
              </div>
            ) : preview ? (
              <>
                <MarkdownFrontmatterView
                  fields={parsedMarkdown.fields}
                  raw={parsedMarkdown.raw}
                />
                <div ref={markdownBodyRef}>
                  <MarkdownRenderer
                    content={parsedMarkdown.body}
                    baseFilePath={preview.path}
                    onRenderStatusChange={setMdStatus}
                  />
                </div>
              </>
            ) : error ? (
              <PreviewLoadError message={error} onRetry={retry} />
            ) : (
              <PreviewSkeleton />
            )}
          </div>
        </div>
        {paging.nextOffset !== null && (
          <PreviewLoadMoreBar
            loading={paging.loadingMore}
            failed={paging.failed}
            onLoadMore={() => void paging.loadMore()}
          />
        )}
      </div>
    );
  }

  if (error) {
    return <PreviewLoadError message={error} onRetry={retry} />;
  }

  if (!preview) {
    return <PreviewSkeleton />;
  }

  return (
    <FilePreviewContent
      file={preview}
      onClose={() => {}}
      hideHeader
      contentZoom={contentZoom}
      onContentZoomChange={onContentZoomChange}
      pdfDraftPath={draftRelativePath}
      pdfDraftRevision={draftRevision}
    />
  );
}

/** 加载骨架屏：文件内容读取期间占位，与通用预览加载态保持一致 */
function PreviewSkeleton() {
  const { t } = useTranslation();
  return (
    <div
      className="h-full space-y-2 p-4"
      role="status"
      aria-live="polite"
      aria-label={t("common.loading", "加载中...")}
    >
      <div className="h-4 w-3/4 rounded bg-gray-200 dark:bg-gray-700 animate-pulse" />
      <div className="h-4 w-1/2 rounded bg-gray-200 dark:bg-gray-700 animate-pulse" />
      <div className="h-4 w-5/6 rounded bg-gray-200 dark:bg-gray-700 animate-pulse" />
      <div className="h-4 w-2/3 rounded bg-gray-200 dark:bg-gray-700 animate-pulse" />
      <div className="h-4 w-1/2 rounded bg-gray-200 dark:bg-gray-700 animate-pulse" />
      <div className="pt-2 text-center text-xs text-gray-400 dark:text-gray-500">
        {t("common.loading", "加载中...")}
      </div>
    </div>
  );
}

function PreviewLoadError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div>
        <p className="text-sm text-red-500 mb-3">{message}</p>
        <button
          onClick={onRetry}
          className="px-3 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors"
        >
          {t("office.retry", "重试")}
        </button>
      </div>
    </div>
  );
}
