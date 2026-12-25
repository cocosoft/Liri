/**
 * MediaToolbar — 媒体工作台上传/批量/分析记录/诊断工具栏
 */
import { useTranslation } from "react-i18next";

interface Props {
  isDark: boolean;
  showUpload: boolean;
  onToggleUpload: () => void;
  batchMode: boolean;
  selectedCount: number;
  onToggleBatchMode: () => void;
  historyCount: number;
  onReopenHistory: () => void;
  onOpenDiagnostics: () => void;
  batchRunning: boolean;
  onOpenBatchDialog: () => void;
  onBatchDelete: () => void;
}

export default function MediaToolbar({
  isDark,
  showUpload,
  onToggleUpload,
  batchMode,
  selectedCount,
  onToggleBatchMode,
  historyCount,
  onReopenHistory,
  onOpenDiagnostics,
  batchRunning,
  onOpenBatchDialog,
  onBatchDelete,
}: Props) {
  const { t } = useTranslation();
  const neutralClass = isDark
    ? "text-gray-400 hover:bg-gray-700"
    : "text-gray-500 hover:bg-gray-100";

  return (
    <div className="flex items-center gap-2">
      <button
        onClick={onToggleUpload}
        className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors ${
          showUpload ? "bg-blue-500 text-white" : neutralClass
        }`}
      >
        ⬆️ {t("media.uploadLabel")}
      </button>
      <button
        onClick={onToggleBatchMode}
        className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors ${
          batchMode ? "bg-blue-500 text-white" : neutralClass
        }`}
      >
        ☑️ {t("media.batchLabel")}
        {selectedCount > 0 && ` (${selectedCount})`}
      </button>
      {historyCount > 0 && (
        <button
          onClick={onReopenHistory}
          className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors ${neutralClass}`}
        >
          🕘 {t("media.batchHistory")} ({historyCount})
        </button>
      )}
      <button
        onClick={onOpenDiagnostics}
        className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors ${neutralClass}`}
      >
        🩺 {t("image.diagnosticsResult")}
      </button>
      {batchMode && selectedCount > 0 && (
        <>
          <button
            onClick={onOpenBatchDialog}
            disabled={batchRunning}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 disabled:opacity-40"
          >
            🔍{" "}
            {batchRunning ? t("media.batchAnalyzing") : t("media.batchAnalyze")}
          </button>
          <button
            onClick={onBatchDelete}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20"
          >
            🗑️ {t("media.deleteSelected")}
          </button>
        </>
      )}
    </div>
  );
}
