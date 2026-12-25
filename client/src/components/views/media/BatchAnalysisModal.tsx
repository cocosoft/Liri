/**
 * BatchAnalysisModal — 批量视觉分析结果弹窗
 */
import { useTranslation } from "react-i18next";
import VisionResultCard from "../../vision/VisionResultCard";
import type { BatchAnalysisEntry } from "./useBatchAnalysis";

interface Props {
  open: boolean;
  running: boolean;
  progress: { done: number; total: number };
  entries: BatchAnalysisEntry[];
  onClose: () => void;
}

export default function BatchAnalysisModal({
  open,
  running,
  progress,
  entries,
  onClose,
}: Props) {
  const { t } = useTranslation();
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-lg bg-white p-4 shadow-xl dark:bg-gray-800">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t("media.batchAnalysis")} ({progress.done}/{progress.total})
          </h3>
          <button
            onClick={onClose}
            disabled={running}
            className="text-xs text-gray-400 hover:text-gray-600 disabled:opacity-40 bg-transparent border-0 cursor-pointer"
          >
            ✕
          </button>
        </div>
        <div className="space-y-3 overflow-y-auto">
          {entries.map((entry) => (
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
                <div className="text-xs text-red-500">{entry.error}</div>
              )}
              {(entry.status === "pending" || entry.status === "running") && (
                <div className="text-xs text-gray-400">
                  {t("media.batchAnalyzing")}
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
