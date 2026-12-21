/**
 * GenericFileRenderer — 非 Office 文件的通用预览渲染器
 *
 * 复用 chat 文件面板的 FilePreviewContent（json / yaml / 代码 / 文本 /
 * 图片 / 音视频 / HTML / PDF / 不支持格式）；markdown 额外展示可见渲染状态
 * （加载中 / 渲染中 / 已渲染 / 部分降级 / 失败），与 chat 面板保持同一套渲染能力。
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import FilePreviewContent from "../../../ChatArea/FilePreviewContent";
import MarkdownRenderer, {
  type MarkdownRenderStatus,
} from "../../../ChatArea/MarkdownRenderer";
import { buildFilePreview, inferFileType } from "../../../../stores/chat";
import type { FileInfo } from "../../../../stores/officeStore";
import type { FilePreview } from "../../../../types";

interface GenericFileRendererProps {
  file: FileInfo;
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

export function GenericFileRenderer({ file }: GenericFileRendererProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mdStatus, setMdStatus] = useState<MarkdownViewStatus>("loading");
  const [reloadTick, setReloadTick] = useState(0);
  const isMarkdown = inferFileType(file.name) === "markdown";

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setError(null);
    setMdStatus("loading");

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

  // markdown：展示可见渲染状态栏（含 mermaid 等异步渲染进度）
  if (isMarkdown) {
    const meta = MD_STATUS_META[mdStatus];
    return (
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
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
        <div className="max-w-none flex-1 min-h-0 overflow-auto p-4">
          {preview ? (
            <MarkdownRenderer
              content={preview.content}
              baseFilePath={preview.path}
              onRenderStatusChange={setMdStatus}
            />
          ) : error ? (
            <PreviewLoadError message={error} onRetry={retry} />
          ) : (
            <div className="flex h-full items-center justify-center">
              <span className="text-sm text-gray-400 animate-pulse">
                {t("common.loading", "加载中...")}
              </span>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (error) {
    return <PreviewLoadError message={error} onRetry={retry} />;
  }

  if (!preview) {
    return (
      <div className="flex h-full items-center justify-center">
        <span className="text-sm text-gray-400 animate-pulse">
          {t("common.loading", "加载中...")}
        </span>
      </div>
    );
  }

  return <FilePreviewContent file={preview} onClose={() => {}} hideHeader />;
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
