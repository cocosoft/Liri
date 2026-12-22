import { useCallback, useEffect, useRef, useState, type UIEvent } from "react";
import { useTranslation } from "react-i18next";
import type { FilePreview } from "../../types";
import MarkdownRenderer from "./MarkdownRenderer";
import CodePreview from "./CodePreview";
import FileTypeIcon from "./FileTypeIcon";
import OfficePreview from "./OfficePreview";
import PdfPreview from "./PdfPreview";
import ImagePreview from "./ImagePreview";
import { formatFileSize } from "../../utils/format";
import { handleClientError } from "../../utils/handleError";
import { openLocalFile } from "../../services/fileOpenService";
import { http } from "../../services/httpClient";
import HtmlPreview from "./HtmlPreview";
import { detectDelimitedDelimiter } from "../../utils/csvPreview";
import DelimitedTable from "./DelimitedTable";
import PreviewLoadMoreBar from "./PreviewLoadMoreBar";
import PreviewZoomOverlay from "./PreviewZoomOverlay";
import MarkdownFrontmatterView from "./markdown/MarkdownFrontmatterView";
import { parseMarkdownFrontmatter } from "../views/office/markdownFrontmatter";
import { useMediaPreviewSrc } from "./useMediaPreviewSrc";
import {
  isPreviewScrolledToBottom,
  usePreviewPaging,
} from "../../hooks/usePreviewPaging";

/** 转义闭合标签，防止注入内容提前终止 srcdoc 中的 script/style */
function escapeClosingTag(content: string, tag: "script" | "style"): string {
  return content.replace(new RegExp(`</${tag}>`, "gi"), `<\\/${tag}>`);
}

/** 预览视图切换按钮样式（CSV 表格/文本、Markdown 预览/源码） */
const previewViewButtonClass = (active: boolean) =>
  `rounded px-2 py-0.5 transition-colors ${
    active
      ? "bg-blue-600 text-white"
      : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
  }`;

interface FilePreviewContentProps {
  file: FilePreview;
  onClose: () => void;
  /** 隐藏内置文件头（由外层提供标题栏时使用，如办公模块中栏预览） */
  hideHeader?: boolean;
  /** PDF/图片缩放百分比（100 = 适应宽度；办公模块工具栏传入） */
  contentZoom?: number;
  /** Ctrl/Cmd + 滚轮缩放回调（办公模块工具栏缩放；缺省不拦截滚轮） */
  onContentZoomChange?: (zoom: number) => void;
}

/**
 * 文件内容预览组件
 * 根据文件类型选择不同的渲染方式：
 * - code: 语法高亮 (复用 CodeBlock)
 * - markdown: Markdown 渲染 (复用 MarkdownRenderer)
 * - json: 格式化 JSON
 * - yaml: 语法高亮展示
 * - image: 图片直接显示
 * - text: 纯文本
 */
function FilePreviewContent({
  file,
  onClose,
  hideHeader = false,
  contentZoom,
  onContentZoomChange,
}: FilePreviewContentProps) {
  const { t } = useTranslation();
  const paging = usePreviewPaging(file);
  const content = paging.content;
  const searchPartial = paging.nextOffset !== null;
  /** CSV/TSV 视图：false = 表格，true = 文本（切换文件时回到表格） */
  const [delimitedAsText, setDelimitedAsText] = useState(false);
  /** Markdown 视图：false = 预览，true = 源码（切换文件时回到预览） */
  const [markdownAsSource, setMarkdownAsSource] = useState(false);
  /** JS/CSS 预览视图：false = 运行预览，true = 源码 */
  const [codeAsSource, setCodeAsSource] = useState(false);
  useEffect(() => {
    setDelimitedAsText(false);
    setMarkdownAsSource(false);
    setCodeAsSource(false);
  }, [file.path]);
  /** PDF/图片缩放：办公模块由工具栏受控传入，聊天文件面板使用本地状态 + 浮层 */
  const [internalZoom, setInternalZoom] = useState(100);
  useEffect(() => {
    setInternalZoom(100);
  }, [file.path]);
  const zoomControlled = contentZoom !== undefined;
  const effectiveZoom = zoomControlled ? contentZoom : internalZoom;
  const handleZoomChange = zoomControlled
    ? onContentZoomChange
    : setInternalZoom;
  const isMediaFile = file.type === "audio" || file.type === "video";
  const mediaPreview = useMediaPreviewSrc(file, isMediaFile);
  const loadMoreBar =
    paging.nextOffset !== null ? (
      <PreviewLoadMoreBar
        loading={paging.loadingMore}
        failed={paging.failed}
        onLoadMore={() => void paging.loadMore()}
      />
    ) : null;

  const loadMoreIfNeeded = () => {
    if (paging.nextOffset === null || paging.loadingMore || paging.failed) {
      return;
    }
    void paging.loadMore();
  };

  const handleContentScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!isPreviewScrolledToBottom(event.currentTarget)) return;
    loadMoreIfNeeded();
  };

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  // Office 文件客户端直渲（docx/xlsx/pptx）：content 始终为空，由 OfficePreview 自行下载二进制
  // （若落在下方 content 判空守卫里，会因为 content 为空永远停在骨架屏）
  if (file.type === "docx" || file.type === "xlsx" || file.type === "pptx") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <OfficePreview file={file} />
      </div>
    );
  }

  // PDF 客户端页面渲染（对标 dsh：二进制流 + pdfjs 逐页 canvas）
  if (file.type === "pdf") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="relative flex flex-1 min-h-0 flex-col">
          <PdfPreview
            file={file}
            contentZoom={effectiveZoom}
            onZoomChange={handleZoomChange}
          />
          {!zoomControlled && (
            <PreviewZoomOverlay
              zoom={effectiveZoom}
              onZoomChange={setInternalZoom}
            />
          )}
        </div>
      </div>
    );
  }

  // 加载态：content 为空时显示骨架屏（异步读取文件内容期间）
  // 音视频文件 content 始终为空（通过 staticUrl 播放），不触发加载态
  if (!file.content && !file.staticUrl) {
    // 图片加载态
    if (file.type === "image") {
      return (
        <div className="flex flex-col h-full">
          <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
          <div className="flex-1 p-4">
            <div className="w-full h-48 bg-gray-200 dark:bg-gray-700 rounded animate-pulse" />
          </div>
        </div>
      );
    }
    // 文本/代码/Office 加载态：骨架屏模拟代码块
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 p-4 space-y-2">
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-3/4" />
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-1/2" />
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-5/6" />
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-2/3" />
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-1/2" />
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-3/4" />
          <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse w-1/3" />
          <div className="pt-3">
            <p className="text-xs text-gray-400 dark:text-gray-500 text-center">
              {t("common.loading")}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (file.type === "image") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="relative flex flex-1 min-h-0 flex-col">
          <ImagePreview
            file={file}
            contentZoom={effectiveZoom}
            onZoomChange={handleZoomChange}
          />
          {!zoomControlled && (
            <PreviewZoomOverlay
              zoom={effectiveZoom}
              onZoomChange={setInternalZoom}
            />
          )}
        </div>
      </div>
    );
  }

  if (file.type === "json") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="min-h-0 flex-1">
          <CodePreview
            key={file.path}
            code={formatJsonContent(content)}
            filePath={file.path}
            language="json"
            partial={searchPartial}
            scrollTestId="preview-scroll"
            onReachBottom={loadMoreIfNeeded}
          />
        </div>
        {loadMoreBar}
      </div>
    );
  }

  // CSV / TSV：按表格渲染（空内容仍走上面的加载态守卫）
  const delimited = detectDelimitedDelimiter(file.name);
  if (file.type === "text" && delimited) {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-gray-200 bg-gray-50 px-4 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
          <button
            type="button"
            data-testid="delimited-view-table"
            aria-pressed={!delimitedAsText}
            onClick={() => setDelimitedAsText(false)}
            className={previewViewButtonClass(!delimitedAsText)}
          >
            {t("office.delimitedViewTable", "表格")}
          </button>
          <button
            type="button"
            data-testid="delimited-view-text"
            aria-pressed={delimitedAsText}
            onClick={() => setDelimitedAsText(true)}
            className={previewViewButtonClass(delimitedAsText)}
          >
            {t("office.delimitedViewText", "文本")}
          </button>
        </div>
        {delimitedAsText ? (
          <>
            <div className="min-h-0 flex-1">
              <CodePreview
                key={file.path}
                code={content}
                filePath={file.path}
                language={file.language || "text"}
                partial={searchPartial}
                scrollTestId="preview-scroll"
                onReachBottom={loadMoreIfNeeded}
              />
            </div>
            {loadMoreBar}
          </>
        ) : (
          <>
            <div
              data-testid="preview-scroll"
              onScroll={handleContentScroll}
              className="flex-1 overflow-auto p-4"
            >
              <DelimitedTable content={content} delimiter={delimited} />
            </div>
            {loadMoreBar}
          </>
        )}
      </div>
    );
  }

  if (file.type === "markdown") {
    const parsedMarkdown = parseMarkdownFrontmatter(content);
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-gray-200 bg-gray-50 px-4 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
          <button
            type="button"
            data-testid="markdown-view-preview"
            aria-pressed={!markdownAsSource}
            onClick={() => setMarkdownAsSource(false)}
            className={previewViewButtonClass(!markdownAsSource)}
          >
            {t("office.markdownViewPreview", "预览")}
          </button>
          <button
            type="button"
            data-testid="markdown-view-source"
            aria-pressed={markdownAsSource}
            onClick={() => setMarkdownAsSource(true)}
            className={previewViewButtonClass(markdownAsSource)}
          >
            {t("office.markdownViewSource", "源码")}
          </button>
        </div>
        {markdownAsSource ? (
          <div className="min-h-0 flex-1">
            <CodePreview
              key={file.path}
              code={content}
              filePath={file.path}
              language={file.language || "markdown"}
              partial={searchPartial}
              scrollTestId="preview-scroll"
              onReachBottom={loadMoreIfNeeded}
            />
          </div>
        ) : (
          // P1-9：`prose dark:prose-invert` 为失效类（未装 typography 插件）⇒ 清理
          <div
            data-testid="preview-scroll"
            onScroll={handleContentScroll}
            className="flex-1 overflow-auto p-4 max-w-none"
          >
            <MarkdownFrontmatterView
              fields={parsedMarkdown.fields}
              raw={parsedMarkdown.raw}
            />
            <MarkdownRenderer
              content={parsedMarkdown.body}
              baseFilePath={file.path}
            />
          </div>
        )}
        {loadMoreBar}
      </div>
    );
  }

  if (file.type === "yaml") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="min-h-0 flex-1">
          <CodePreview
            key={file.path}
            code={content}
            filePath={file.path}
            language={file.language || "yaml"}
            partial={searchPartial}
            scrollTestId="preview-scroll"
            onReachBottom={loadMoreIfNeeded}
          />
        </div>
        {loadMoreBar}
      </div>
    );
  }

  // 音频文件：使用 <audio> 标签播放
  if (file.type === "audio") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 flex items-center justify-center p-4 bg-gray-50 dark:bg-gray-900">
          <div className="w-full max-w-md">
            {mediaPreview.failed ? (
              <p className="text-center text-sm text-gray-500 dark:text-gray-400">
                {t("chat.fileLoadFailed", "文件加载失败")}
              </p>
            ) : mediaPreview.src ? (
              <audio
                controls
                src={mediaPreview.src}
                onError={() => mediaPreview.handleError()}
                className="w-full"
                preload="metadata"
              >
                <p>{t("chat.audioNotSupported", "您的浏览器不支持音频播放")}</p>
              </audio>
            ) : (
              <p
                role="status"
                className="text-center text-xs text-gray-400 dark:text-gray-500"
              >
                {t("common.loading", "加载中...")}
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 视频文件：使用 <video> 标签播放
  if (file.type === "video") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 flex items-center justify-center bg-black">
          {mediaPreview.failed ? (
            <p className="text-sm text-gray-300">
              {t("chat.fileLoadFailed", "文件加载失败")}
            </p>
          ) : mediaPreview.src ? (
            <video
              controls
              src={mediaPreview.src}
              onError={() => mediaPreview.handleError()}
              className="max-w-full max-h-full"
              preload="metadata"
            >
              <p>{t("chat.videoNotSupported", "您的浏览器不支持视频播放")}</p>
            </video>
          ) : (
            <p role="status" className="text-xs text-gray-400">
              {t("common.loading", "加载中...")}
            </p>
          )}
        </div>
      </div>
    );
  }

  // 不支持的格式：显示文件元信息
  if (file.type === "unsupported") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 flex items-center justify-center p-8">
          <div className="text-center">
            <svg
              className="w-12 h-12 mx-auto mb-3 text-gray-300 dark:text-gray-600"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"
              />
            </svg>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-1">
              {t("chat.unsupportedPreview", "暂不支持预览此格式")}
            </p>
            <p className="text-xs text-gray-400 dark:text-gray-500">
              {file.name}
              {file.size
                ? ` · ${file.size >= 1024 ? `${(file.size / 1024).toFixed(1)} KB` : `${file.size} B`}`
                : ""}
            </p>
          </div>
        </div>
      </div>
    );
  }

  // HTML：静态安全预览（默认，清洗 + CSP + 禁脚本）/ 交互沙箱预览
  if (file.type === "html") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 min-h-0">
          <HtmlPreview key={file.path} file={file} />
        </div>
      </div>
    );
  }

  // JavaScript：包装为空白页面在沙箱中执行（操作 DOM 的脚本可见输出）
  if (file.type === "code" && file.language === "javascript") {
    const jsDoc = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>JS 预览</title></head>
<body>
<script>${escapeClosingTag(file.content, "script")}<\/script>
</body>
</html>`;
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-gray-200 bg-gray-50 px-4 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
          <button
            type="button"
            data-testid="code-view-preview"
            aria-pressed={!codeAsSource}
            onClick={() => setCodeAsSource(false)}
            className={previewViewButtonClass(!codeAsSource)}
          >
            {t("office.markdownViewPreview", "预览")}
          </button>
          <button
            type="button"
            data-testid="code-view-source"
            aria-pressed={codeAsSource}
            onClick={() => setCodeAsSource(true)}
            className={previewViewButtonClass(codeAsSource)}
          >
            {t("office.markdownViewSource", "源码")}
          </button>
        </div>
        {codeAsSource ? (
          <div className="min-h-0 flex-1">
            <CodePreview
              key={file.path}
              code={content}
              filePath={file.path}
              language={file.language}
              partial={searchPartial}
              scrollTestId="preview-scroll"
              onReachBottom={loadMoreIfNeeded}
            />
          </div>
        ) : (
          <div className="flex-1 overflow-auto bg-white dark:bg-gray-900">
            <iframe
              title={file.name}
              srcDoc={jsDoc}
              sandbox="allow-scripts allow-popups allow-forms allow-modals"
              className="w-full h-full border-0"
            />
          </div>
        )}
        {loadMoreBar}
      </div>
    );
  }

  // CSS：包装为示例页面应用样式，展示实际渲染效果
  if (file.type === "code" && file.language === "css") {
    const cssDoc = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>CSS 预览</title>
<style>${escapeClosingTag(file.content, "style")}<\/style>
</head>
<body>
  <div class="pyapp-css-preview" style="padding:24px;font-family:system-ui,sans-serif">
    <h1>标题 Heading</h1>
    <p>段落文本 Paragraph text</p>
    <a href="#">链接 Link</a>
    <button>按钮 Button</button>
    <ul><li>列表项 List item</li><li>列表项 List item</li></ul>
    <blockquote>引用 Blockquote</blockquote>
    <code>inline code</code>
  </div>
</body>
</html>`;
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-gray-200 bg-gray-50 px-4 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
          <button
            type="button"
            data-testid="code-view-preview"
            aria-pressed={!codeAsSource}
            onClick={() => setCodeAsSource(false)}
            className={previewViewButtonClass(!codeAsSource)}
          >
            {t("office.markdownViewPreview", "预览")}
          </button>
          <button
            type="button"
            data-testid="code-view-source"
            aria-pressed={codeAsSource}
            onClick={() => setCodeAsSource(true)}
            className={previewViewButtonClass(codeAsSource)}
          >
            {t("office.markdownViewSource", "源码")}
          </button>
        </div>
        {codeAsSource ? (
          <div className="min-h-0 flex-1">
            <CodePreview
              key={file.path}
              code={content}
              filePath={file.path}
              language={file.language || "css"}
              partial={searchPartial}
              scrollTestId="preview-scroll"
              onReachBottom={loadMoreIfNeeded}
            />
          </div>
        ) : (
          <div className="flex-1 overflow-auto bg-white dark:bg-gray-900">
            <iframe
              title={file.name}
              srcDoc={cssDoc}
              sandbox="allow-popups allow-forms"
              className="w-full h-full border-0"
            />
          </div>
        )}
        {loadMoreBar}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
      <div className="min-h-0 flex-1">
        <CodePreview
          key={file.path}
          code={content}
          filePath={file.path}
          language={file.language || "text"}
          partial={searchPartial}
          scrollTestId="preview-scroll"
          onReachBottom={loadMoreIfNeeded}
        />
      </div>
      {loadMoreBar}
    </div>
  );
}

interface FileHeaderProps {
  file: FilePreview;
  onClose: () => void;
  hidden?: boolean;
}

function FileHeader({ file, onClose, hidden = false }: FileHeaderProps) {
  const { t } = useTranslation();
  const [headerError, setHeaderError] = useState<string | null>(null);
  const headerErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  useEffect(
    () => () => {
      if (headerErrorTimerRef.current)
        clearTimeout(headerErrorTimerRef.current);
    },
    [],
  );
  if (hidden) return null;
  const showHeaderError = (message: string) => {
    setHeaderError(message);
    if (headerErrorTimerRef.current) clearTimeout(headerErrorTimerRef.current);
    headerErrorTimerRef.current = setTimeout(
      () => setHeaderError(null),
      3000,
    );
  };
  const handleOpenWithSystem = async () => {
    if (!file.path) {
      showHeaderError(t("office.openWithSystemFailed", "用系统应用打开失败"));
      return;
    }
    try {
      await openLocalFile(file.path);
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:FilePreview",
        action: "openWithSystem",
      });
      showHeaderError(t("office.openWithSystemFailed", "用系统应用打开失败"));
    }
  };
  /** 通过带鉴权的流接口下载当前文件（避免直连 URL 无鉴权头 401） */
  const handleDownload = async () => {
    if (!file.path) {
      showHeaderError(t("office.downloadFailed", "下载失败"));
      return;
    }
    try {
      const res = await http.get<Blob>(
        `/api/file/stream?path=${encodeURIComponent(file.path)}`,
        { responseType: "blob" },
      );
      if (res.ok === false) {
        throw new Error(res.error?.message || "download failed");
      }
      if (typeof URL.createObjectURL !== "function") {
        throw new Error("URL.createObjectURL unavailable");
      }
      const url = URL.createObjectURL(res.data as Blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = file.name || "download";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL?.(url);
      }
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:FilePreview",
        action: "download",
      });
      showHeaderError(t("office.downloadFailed", "下载失败"));
    }
  };
  const openHint = t("office.openWithSystemHint", "用系统应用打开");
  const downloadLabel = t("office.download", "下载");
  return (
    <div className="flex items-center justify-between px-4 py-2 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
      <div className="flex items-center gap-2 min-w-0">
        <FileTypeIcon type={file.type} />
        <span className="text-sm font-medium text-gray-700 dark:text-gray-300 truncate">
          {file.name}
        </span>
        {file.size && (
          <span className="text-xs text-gray-400 flex-shrink-0">
            {formatFileSize(file.size)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {headerError && (
          <span
            role="alert"
            data-testid="file-header-error"
            className="text-xs text-red-500 dark:text-red-400"
          >
            {headerError}
          </span>
        )}
        <button
          type="button"
          data-testid="file-download"
          onClick={() => void handleDownload()}
          title={downloadLabel}
          aria-label={downloadLabel}
          className="px-2 py-0.5 text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 rounded hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
        >
          {downloadLabel}
        </button>
        <button
          type="button"
          data-testid="file-open-with-system"
          onClick={() => void handleOpenWithSystem()}
          title={openHint}
          aria-label={openHint}
          className="px-2 py-0.5 text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 rounded hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
        >
          {t("office.openWithSystem", "系统打开")}
        </button>
        <button
          onClick={onClose}
          className="p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
          title={t("chat.closePreview")}
        >
          <svg
            className="w-4 h-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

/** 格式化 JSON 文本；解析失败时原样返回（高亮器仍可展示源码） */
function formatJsonContent(content: string): string {
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch (e) {
    handleClientError(e, {
      module: "components:chat:FilePreview",
      action: "parseJson",
    });
    return content;
  }
}

export default FilePreviewContent;
