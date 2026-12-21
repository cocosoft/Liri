import { useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { FilePreview } from "../../types";
import MarkdownRenderer from "./MarkdownRenderer";
import CodeBlock from "./CodeBlock";
import FileTypeIcon from "./FileTypeIcon";
import OfficePreview from "./OfficePreview";
import PdfPreview from "./PdfPreview";
import { formatFileSize } from "../../utils/format";
import { handleClientError } from "../../utils/handleError";
import { buildBackendFileHtmlUrl } from "../../services/backendUrl";
import {
  detectDelimitedDelimiter,
  parseDelimitedText,
  type DelimitedDelimiter,
} from "../../utils/csvPreview";

/** 转义闭合标签，防止注入内容提前终止 srcdoc 中的 script/style */
function escapeClosingTag(content: string, tag: "script" | "style"): string {
  return content.replace(new RegExp(`</${tag}>`, "gi"), `<\\/${tag}>`);
}

interface FilePreviewContentProps {
  file: FilePreview;
  onClose: () => void;
  /** 隐藏内置文件头（由外层提供标题栏时使用，如办公模块中栏预览） */
  hideHeader?: boolean;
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
}: FilePreviewContentProps) {
  const { t } = useTranslation();
  const [imageError, setImageError] = useState(false);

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
        <PdfPreview file={file} />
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

  if (file.type === "image" && !imageError) {
    return (
      <div className="flex flex-col h-full">
        <div className="flex items-center justify-between px-4 py-2 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
          <div className="flex items-center gap-2 min-w-0">
            <svg
              className="w-4 h-4 flex-shrink-0 text-gray-400"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
              />
            </svg>
            <span className="text-sm font-medium text-gray-700 dark:text-gray-300 truncate">
              {file.name}
            </span>
            {file.size && (
              <span className="text-xs text-gray-400 flex-shrink-0">
                {formatFileSize(file.size)}
              </span>
            )}
          </div>
          <button
            onClick={handleClose}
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
        <div className="flex-1 overflow-auto p-4 bg-gray-50 dark:bg-gray-900 flex items-center justify-center">
          <img
            src={file.content}
            alt={file.name}
            className="max-w-full max-h-full object-contain rounded shadow-sm"
            onError={() => setImageError(true)}
          />
        </div>
      </div>
    );
  }

  if (file.type === "image" && imageError) {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 flex items-center justify-center p-8 text-gray-400 dark:text-gray-500">
          <div className="text-center">
            <svg
              className="w-12 h-12 mx-auto mb-2"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
              />
            </svg>
            <p className="text-sm">
              {t("chat.imageLoadFailed", "图片加载失败")}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (file.type === "json") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 overflow-auto p-4">
          <CodeBlock
            language="json"
            code={formatJsonContent(file.content)}
          />
        </div>
      </div>
    );
  }

  // CSV / TSV：按表格渲染（空内容仍走上面的加载态守卫）
  const delimited = detectDelimitedDelimiter(file.name);
  if (file.type === "text" && delimited) {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 overflow-auto p-4">
          <DelimitedTable content={file.content} delimiter={delimited} />
        </div>
      </div>
    );
  }

  if (file.type === "markdown") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        {/* P1-9：`prose dark:prose-invert` 为失效类（未装 typography 插件）⇒ 清理 */}
        <div className="flex-1 overflow-auto p-4 max-w-none">
          <MarkdownRenderer
            content={file.content}
            baseFilePath={file.path}
          />
        </div>
      </div>
    );
  }

  if (file.type === "yaml") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 overflow-auto p-4">
          <CodeBlock language={file.language || "yaml"} code={file.content} />
        </div>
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
            <audio
              controls
              src={file.staticUrl}
              className="w-full"
              preload="metadata"
            >
              <p>{t("chat.audioNotSupported", "您的浏览器不支持音频播放")}</p>
            </audio>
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
          <video
            controls
            src={file.staticUrl}
            className="max-w-full max-h-full"
            preload="metadata"
          >
            <p>{t("chat.videoNotSupported", "您的浏览器不支持视频播放")}</p>
          </video>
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

  // HTML：iframe 加载（路径段 URL，页面内相对引用的 css/js/图片可正常加载；sandbox 隔离脚本）
  if (file.type === "html") {
    return (
      <div className="flex flex-col h-full">
        <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
        <div className="flex-1 overflow-auto bg-white dark:bg-gray-900">
          <iframe
            title={file.name}
            src={buildBackendFileHtmlUrl(file.path)}
            sandbox="allow-scripts allow-popups allow-forms allow-modals"
            className="w-full h-full border-0"
          />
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
        <div className="flex-1 overflow-auto bg-white dark:bg-gray-900">
          <iframe
            title={file.name}
            srcDoc={jsDoc}
            sandbox="allow-scripts allow-popups allow-forms allow-modals"
            className="w-full h-full border-0"
          />
        </div>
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
        <div className="flex-1 overflow-auto bg-white dark:bg-gray-900">
          <iframe
            title={file.name}
            srcDoc={cssDoc}
            sandbox="allow-popups allow-forms"
            className="w-full h-full border-0"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      <FileHeader file={file} onClose={handleClose} hidden={hideHeader} />
      <div className="flex-1 overflow-auto">
        <CodeBlock language={file.language || "text"} code={file.content} />
      </div>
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
  if (hidden) return null;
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

/** 表格预览最大行数（避免超大 CSV 撑爆 DOM） */
const MAX_DELIMITED_PREVIEW_ROWS = 500;

function DelimitedTable({
  content,
  delimiter,
}: {
  content: string;
  delimiter: DelimitedDelimiter;
}) {
  const { t } = useTranslation();
  const rows = parseDelimitedText(content, delimiter);
  if (rows.length === 0) {
    return (
      <p className="text-sm text-gray-400">{t("office.docPreviewEmptyWorkbook", "空表格")}</p>
    );
  }
  const header = rows[0];
  const allRows = rows.slice(1);
  const bodyRows = allRows.slice(0, MAX_DELIMITED_PREVIEW_ROWS);
  const columnCount = Math.max(
    header.length,
    ...bodyRows.map((r) => r.length),
    1,
  );
  const columns = Array.from({ length: columnCount }, (_, i) => i);

  return (
    <div>
      <div className="overflow-auto rounded border border-gray-200 dark:border-gray-700">
        <table className="min-w-full border-collapse text-xs">
          <thead className="bg-gray-100 dark:bg-gray-800">
            <tr>
              {columns.map((col) => (
                <th
                  key={col}
                  className="border border-gray-200 dark:border-gray-700 px-2 py-1.5 text-left font-semibold text-gray-700 dark:text-gray-200 whitespace-pre-wrap break-words"
                >
                  {header[col] ?? ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bodyRows.map((row, rowIndex) => (
              <tr
                key={rowIndex}
                className="odd:bg-white even:bg-gray-50 dark:odd:bg-gray-900 dark:even:bg-gray-800/50"
              >
                {columns.map((col) => (
                  <td
                    key={col}
                    className="border border-gray-200 dark:border-gray-700 px-2 py-1.5 align-top text-gray-700 dark:text-gray-300 whitespace-pre-wrap break-words"
                  >
                    {row[col] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {allRows.length > MAX_DELIMITED_PREVIEW_ROWS && (
        <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">
          {t("chat.previewRowsLimited", "仅显示前 {{count}} 行", {
            count: MAX_DELIMITED_PREVIEW_ROWS,
          })}
        </p>
      )}
    </div>
  );
}

export default FilePreviewContent;
