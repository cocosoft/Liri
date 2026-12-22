/**
 * FileListViewer — 会话文件列表 + 文件预览
 *
 * 从 FilePreviewPanel 的 session Tab 抽取的纯内容组件。
 * 不包含 FilePreviewPanel 的 Tab 栏、拖拽、收起/展开（由 ChatInspector 主框架接管）。
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChatStore, buildFilePreview } from "../../stores/chat";
import { useShallow } from "zustand/shallow";
import { handleClientError } from "../../utils/handleError";
import FilePreviewContent from "../ChatArea/FilePreviewContent";
import FileTypeBadge from "../ChatArea/FileTypeBadge";
import { ErrorBoundary } from "../views/office/components/ErrorBoundary";
import type { FilePreview } from "../../types";

// ─── 子组件 ───────────────────────────────────────

/** 空状态 */
function EmptyState() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center justify-center h-full p-6 text-center">
      <svg
        className="w-12 h-12 text-gray-300 dark:text-gray-600 mb-3"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.5}
          d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"
        />
      </svg>
      <p className="text-sm text-gray-400 dark:text-gray-500">
        {t("chatInspector.noFiles")}
      </p>
      <p className="text-xs text-gray-300 dark:text-gray-600 mt-1">
        {t("chatInspector.aiGeneratesFiles")}
      </p>
    </div>
  );
}

/** 单个文件行 */
function FileRow({
  file,
  onSelect,
}: {
  file: FilePreview;
  onSelect: (file: FilePreview) => void;
}) {
  const formatBytes = (bytes?: number) => {
    if (!bytes) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <button
      onClick={() => onSelect(file)}
      className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors group"
    >
      <FileTypeBadge type={file.type} />
      <div className="flex-1 min-w-0">
        <div className="text-sm text-gray-700 dark:text-gray-300 truncate">
          {file.name}
        </div>
        <div className="text-xs text-gray-400 truncate">{file.path}</div>
      </div>
      {file.size && (
        <span className="text-xs text-gray-400 flex-shrink-0">
          {formatBytes(file.size)}
        </span>
      )}
    </button>
  );
}

/** 文件列表（从 FilePreviewPanel 内部 FileList 抽取） */
function FileList({
  files,
  onSelect,
}: {
  files: FilePreview[];
  onSelect: (file: FilePreview) => void;
}) {
  const { t } = useTranslation();
  if (files.length === 0) return null;

  // 2026-12-07：产物（工具写出 / 项目 sandbox）优先，AI 仅读取过的文件单独分组，
  // 避免把源码阅读记录混进“会话产物”里。
  const deliverables = files.filter((f) => f.origin !== "read");
  const readFiles = files.filter((f) => f.origin === "read");

  return (
    <div className="flex-1 overflow-y-auto p-2 space-y-1">
      {[...deliverables].reverse().map((file) => (
        <FileRow key={`gen-${file.path}`} file={file} onSelect={onSelect} />
      ))}
      {readFiles.length > 0 && (
        <div className="px-3 pt-3 pb-1 text-[11px] font-medium text-gray-400 dark:text-gray-500">
          {t("chatInspector.readFiles")}
        </div>
      )}
      {[...readFiles].reverse().map((file) => (
        <FileRow key={`read-${file.path}`} file={file} onSelect={onSelect} />
      ))}
    </div>
  );
}

// ─── 主组件 ───────────────────────────────────────

export default function FileListViewer() {
  const { t } = useTranslation();
  const {
    previewFile,
    sessionFiles,
    readFileToPreview,
    setPreviewFile,
    clearSessionFiles,
  } = useChatStore(
    useShallow((s) => ({
      previewFile: s.previewFile,
      sessionFiles: s.sessionFiles,
      readFileToPreview: s.readFileToPreview,
      setPreviewFile: s.setPreviewFile,
      clearSessionFiles: s.clearSessionFiles,
    })),
  );

  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);

  const handleClose = useCallback(() => {
    setPreviewFile(null);
  }, [setPreviewFile]);

  /** 重新读取当前预览文件并重挂渲染器（对齐 dsh 预览头部 reload 动作） */
  const handleRefresh = useCallback(async () => {
    if (!previewFile || refreshing) return;
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      const fresh = await buildFilePreview(previewFile.path);
      const files = useChatStore.getState().sessionFiles;
      const idx = files.findIndex((f) => f.path === previewFile.path);
      if (idx !== -1) {
        const updated = [...files];
        updated[idx] = { ...updated[idx], ...fresh, origin: files[idx].origin };
        useChatStore.setState({ sessionFiles: updated });
      }
      setPreviewFile(fresh);
      setRefreshTick((v) => v + 1);
    } catch (err) {
      handleClientError(err, {
        module: "components:ChatInspector:FileListViewer",
        action: "refreshPreview",
      });
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  }, [previewFile, refreshing, setPreviewFile]);

  const handleSelectFile = useCallback(
    (file: FilePreview) => {
      readFileToPreview(file.path);
    },
    [readFileToPreview],
  );

  // ESC 关闭预览
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && previewFile) {
        setPreviewFile(null);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [previewFile, setPreviewFile]);

  /** 切换文件后清除刷新失败提示 */
  useEffect(() => {
    setRefreshFailed(false);
  }, [previewFile?.path]);

  const hasFiles = sessionFiles.length > 0;

  // 文件预览视图
  if (previewFile) {
    return (
      <div className="flex flex-col h-full">
        {/* 预览头部 */}
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700">
          <div className="flex items-center gap-2 text-sm">
            <button
              onClick={handleClose}
              className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded transition-colors"
              title={t("chatInspector.backToFileList")}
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
                  d="M15 19l-7-7 7-7"
                />
              </svg>
            </button>
            <FileTypeBadge type={previewFile.type} />
            <span className="text-gray-700 dark:text-gray-300 font-medium truncate">
              {previewFile.name}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {refreshFailed && (
              <span
                role="alert"
                data-testid="file-preview-refresh-failed"
                className="text-[11px] text-red-500 dark:text-red-400"
              >
                {t("office.previewRefreshFailed", "刷新预览失败")}
              </span>
            )}
            <button
              type="button"
              data-testid="file-preview-refresh"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              title={t("office.refreshPreview", "刷新预览")}
              aria-label={t("office.refreshPreview", "刷新预览")}
              className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded transition-colors disabled:opacity-40"
            >
              ↻
            </button>
          </div>
        </div>
        {/* 预览内容：渲染器异常时降级为可重试错误态，避免整块文件面板崩溃 */}
        <div className="flex-1 overflow-hidden">
          <ErrorBoundary
            key={`${previewFile.path}:${refreshTick}`}
            message={t("chat.previewRenderFailed", "预览渲染失败")}
          >
            <FilePreviewContent file={previewFile} onClose={handleClose} />
          </ErrorBoundary>
        </div>
      </div>
    );
  }

  // 文件列表视图
  if (hasFiles) {
    return (
      <div className="flex flex-col h-full">
        {/* 列表头部 */}
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700">
          <div className="flex items-center gap-2">
            <svg
              className="w-4 h-4 text-gray-500"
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
            <span className="text-xs font-medium text-gray-700 dark:text-gray-300">
              {t("chatInspector.sessionFiles", {
                count: sessionFiles.length,
              })}
            </span>
          </div>
          <button
            onClick={clearSessionFiles}
            className="p-1 text-xs text-gray-400 hover:text-red-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded transition-colors"
            title={t("chatInspector.clearFileList")}
          >
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
              />
            </svg>
          </button>
        </div>
        {/* 文件列表 */}
        <FileList files={sessionFiles} onSelect={handleSelectFile} />
      </div>
    );
  }

  // 空状态
  return <EmptyState />;
}
