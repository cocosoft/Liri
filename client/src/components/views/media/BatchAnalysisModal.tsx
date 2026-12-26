/**
 * BatchAnalysisModal — 批量视觉分析结果弹窗
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import VisionResultCard from "../../vision/VisionResultCard";
import { downloadVisionText } from "../../vision/visionResultText";
import { buildBatchAnalysisText } from "./batchAnalysisText";
import type {
  BatchAnalysisEntry,
  BatchAnalysisStatus,
} from "./useBatchAnalysis";

type StatusFilter = "all" | BatchAnalysisStatus;

const STATUS_FILTERS: StatusFilter[] = [
  "all",
  "ok",
  "error",
  "canceled",
  "running",
  "pending",
];

interface Props {
  open: boolean;
  running: boolean;
  progress: { done: number; total: number };
  entries: BatchAnalysisEntry[];
  onClose: () => void;
  onClear: () => void;
  onCancel: () => void;
  onRetry: (id: string) => void;
  onRetryAll: () => void;
}

export default function BatchAnalysisModal({
  open,
  running,
  progress,
  entries,
  onClose,
  onClear,
  onCancel,
  onRetry,
  onRetryAll,
}: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [copiedAll, setCopiedAll] = useState(false);
  if (!open) return null;

  const handleCopyAll = async () => {
    try {
      const text = buildBatchAnalysisText(entries);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
      }
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 1500);
    } catch {
      // @ignore-catch — 剪贴板不可用时忽略
    }
  };

  const normalized = query.trim().toLowerCase();
  const visibleEntries = entries.filter((entry) => {
    if (statusFilter !== "all" && entry.status !== statusFilter) return false;
    if (!normalized) return true;
    return `${entry.label} ${entry.error ?? ""} ${JSON.stringify(entry.data ?? {})}`
      .toLowerCase()
      .includes(normalized);
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-lg bg-white p-4 shadow-xl dark:bg-gray-800">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {running ? t("media.batchAnalysis") : t("media.batchHistory")} (
            {progress.done}/{progress.total})
          </h3>
          <div className="flex items-center gap-2">
            {entries.length > 0 && (
              <>
                <button
                  onClick={() =>
                    downloadVisionText(
                      "vision-batch-results.txt",
                      buildBatchAnalysisText(entries),
                    )
                  }
                  className="text-xs text-gray-400 hover:text-blue-500 bg-transparent border-0 cursor-pointer"
                >
                  {t("media.batchExport")}
                </button>
                <button
                  onClick={() =>
                    downloadVisionText(
                      "vision-batch-results.json",
                      JSON.stringify(entries, null, 2),
                    )
                  }
                  className="text-xs text-gray-400 hover:text-blue-500 bg-transparent border-0 cursor-pointer"
                >
                  {t("media.batchExportJson")}
                </button>
                <button
                  onClick={handleCopyAll}
                  className="text-xs text-gray-400 hover:text-blue-500 bg-transparent border-0 cursor-pointer"
                >
                  {copiedAll ? t("image.copied") : t("media.batchCopyAll")}
                </button>
              </>
            )}
            {running && (
              <button
                onClick={onCancel}
                className="text-xs text-amber-500 hover:text-amber-400 bg-transparent border-0 cursor-pointer"
              >
                {t("common.cancel")}
              </button>
            )}
            {!running &&
              entries.some(
                (entry) => entry.status === "error" && entry.url,
              ) && (
                <button
                  onClick={onRetryAll}
                  className="text-xs text-blue-500 hover:underline bg-transparent border-0 cursor-pointer"
                >
                  {t("media.batchRetryAll")}
                </button>
              )}
            {!running && entries.length > 0 && (
              <button
                onClick={() => {
                  setQuery("");
                  setStatusFilter("all");
                  onClear();
                }}
                className="text-xs text-gray-400 hover:text-red-500 bg-transparent border-0 cursor-pointer"
              >
                {t("media.batchClear")}
              </button>
            )}
            <button
              onClick={onClose}
              disabled={running}
              className="text-xs text-gray-400 hover:text-gray-600 disabled:opacity-40 bg-transparent border-0 cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>
        {entries.length > 0 && (
          <div className="mb-3 flex items-center gap-2">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("media.batchSearchPlaceholder")}
              className="flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              aria-label={t("media.batchStatusFilter")}
              className="rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            >
              {STATUS_FILTERS.map((status) => (
                <option key={status} value={status}>
                  {status === "all"
                    ? t("common.all")
                    : t(`media.batchStatus.${status}`)}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="space-y-3 overflow-y-auto">
          {normalized && visibleEntries.length === 0 && (
            <div className="py-4 text-center text-xs text-gray-400">
              {t("media.batchNoMatches")}
            </div>
          )}
          {visibleEntries.map((entry) => (
            <div
              key={entry.id}
              className="rounded border border-gray-200 p-2 dark:border-gray-700"
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                <span className="truncate">{entry.label}</span>
                <span className="shrink-0">
                  {entry.type === "video"
                    ? t("media.videoAnalysis")
                    : t("image.imageAnalysis")}{" "}
                  · {t(`media.batchStatus.${entry.status}`)}
                </span>
              </div>
              {entry.status === "ok" && entry.data && (
                <VisionResultCard data={entry.data} toolName={entry.toolName} />
              )}
              {entry.status === "error" && (
                <div className="flex items-center justify-between gap-2 text-xs text-red-500">
                  <span className="break-words">{entry.error}</span>
                  {entry.url && (
                    <button
                      onClick={() => onRetry(entry.id)}
                      disabled={running}
                      className="shrink-0 text-xs text-blue-500 hover:underline bg-transparent border-0 cursor-pointer disabled:opacity-40"
                    >
                      {t("media.batchRetry")}
                    </button>
                  )}
                </div>
              )}
              {(entry.status === "pending" || entry.status === "running") && (
                <div className="text-xs text-gray-400">
                  {t("media.batchAnalyzing")}
                </div>
              )}
              {entry.status === "canceled" && (
                <div className="text-xs text-amber-500">
                  {t("media.batchCanceledItem")}
                </div>
              )}
            </div>
          ))}
        </div>
        {running && (
          <div className="mt-3 text-xs text-blue-500">
            {t("media.batchAnalyzing")} {progress.done}/{progress.total}
          </div>
        )}
      </div>
    </div>
  );
}
