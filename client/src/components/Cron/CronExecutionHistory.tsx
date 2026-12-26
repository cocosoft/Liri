/**
 * 定时任务运行历史（Phase 0 / Task 0-2）
 *
 * 数据源改为 `GET /v1/cron/runs`（真实运行日志），不再从任务 `lastRun` 推导；
 * 失败状态按真实 `status === "failed"` 展示。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConfigStore } from "../../stores/configStore";
import { cronService } from "../../services/backgroundTaskService";
import type { CronRunLogEntry } from "../../api/types/cron";
import type { CronTask } from "../../types";

interface ExecutionRecord {
  id: string;
  taskId: string;
  taskName: string;
  startTime: string;
  durationMs: number;
  status: "success" | "failed";
  output: string;
  error?: string;
}

interface CronExecutionHistoryProps {
  tasks: CronTask[];
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function CronExecutionHistory({ tasks }: CronExecutionHistoryProps) {
  const { t } = useTranslation();
  const { config, loadConfig } = useConfigStore();
  const isDark = config.theme === "dark";
  const locale =
    typeof document !== "undefined" && document.documentElement.lang
      ? document.documentElement.lang
      : "zh-CN";

  const [entries, setEntries] = useState<CronRunLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "success" | "failed">("all");

  const taskSignature = tasks
    .map((task) => `${task.id}:${task.lastRun ?? ""}`)
    .join("|");

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    cronService
      .getRuns({ limit: 50 })
      .then((page) => {
        if (cancelled) return;
        setEntries(Array.isArray(page?.entries) ? page.entries : []);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setEntries([]);
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskSignature]);

  const records: ExecutionRecord[] = entries.map((entry) => {
    const task = tasks.find((item) => item.id === entry.jobId);
    const failed = entry.status === "failed";
    return {
      id: entry.id,
      taskId: entry.jobId,
      taskName: task?.name ?? entry.jobId,
      startTime: new Date(entry.runAtMs || entry.ts).toLocaleString(locale),
      durationMs: entry.durationMs ?? 0,
      status: failed ? "failed" : "success",
      output: failed
        ? ""
        : (entry.summary ?? t("cron.historyCompleted", "Completed")),
      error: entry.error ?? entry.deliveryError,
    };
  });

  const filteredRecords =
    filter === "all"
      ? records
      : records.filter((record) => record.status === filter);

  const getStatusStyle = (status: string) => {
    switch (status) {
      case "success":
        return isDark
          ? "bg-green-900/30 text-green-400"
          : "bg-green-100 text-green-700";
      case "failed":
        return isDark
          ? "bg-red-900/30 text-red-400"
          : "bg-red-100 text-red-700";
      default:
        return isDark
          ? "bg-gray-700 text-gray-400"
          : "bg-gray-100 text-gray-600";
    }
  };

  if (loading) {
    return (
      <div className="p-8 text-center text-sm text-gray-400">
        {t("common.loading", "Loading...")}
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="p-8 text-center text-sm text-red-500">{loadError}</div>
    );
  }

  if (records.length === 0) {
    return (
      <div className="p-8 flex flex-col items-center justify-center text-center">
        <svg
          className="w-16 h-16 text-gray-300 dark:text-gray-600 mb-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={1}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        <p className="text-gray-400 dark:text-gray-500 text-sm mb-1">
          {t("cron.noHistoryTitle", "No execution history")}
        </p>
        <p className="text-gray-400 dark:text-gray-500 text-xs">
          {t("cron.noHistoryDesc", "Records will appear here after tasks run")}
        </p>
      </div>
    );
  }

  return (
    <div className="p-4">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300">
          {t("cron.tabHistory", "Execution History")}
          <span className="ml-1 text-xs text-gray-400">
            ({filteredRecords.length})
          </span>
        </h3>
        <div className="flex gap-2">
          {(["all", "success", "failed"] as const).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`px-3 py-1 text-xs rounded-full transition-colors ${
                filter === f
                  ? "bg-blue-600 text-white"
                  : isDark
                    ? "bg-gray-700 text-gray-300 hover:bg-gray-600"
                    : "bg-gray-100 text-gray-600 hover:bg-gray-200"
              }`}
            >
              {f === "all"
                ? t("cron.all", "All")
                : f === "success"
                  ? t("cron.statusSuccess", "Success")
                  : t("cron.statusFailed", "Failed")}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        {filteredRecords.length === 0 ? (
          <p className="text-center text-gray-400 py-8 text-sm">
            {t("cron.noFilterMatch", "No matching records")}
          </p>
        ) : (
          filteredRecords.map((record) => (
            <div
              key={record.id}
              className={`rounded-lg border ${isDark ? "border-gray-700 bg-gray-700/30" : "border-gray-200 bg-gray-50"}`}
            >
              <div className="p-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <span
                      className={`px-2 py-0.5 text-xs rounded-full ${getStatusStyle(record.status)}`}
                    >
                      {record.status === "failed"
                        ? t("cron.statusFailed", "Failed")
                        : t("cron.statusSuccess", "Success")}
                    </span>
                    <span
                      className={`text-sm font-medium ${isDark ? "text-gray-100" : "text-gray-900"}`}
                    >
                      {record.taskName}
                    </span>
                  </div>
                  <div className="flex items-center gap-4">
                    <span
                      className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
                    >
                      {record.startTime}
                    </span>
                    <span
                      className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
                    >
                      {formatDuration(record.durationMs)}
                    </span>
                  </div>
                </div>
                {record.error && (
                  <div className="mt-2">
                    <pre
                      className={`text-xs p-2 rounded ${isDark ? "bg-red-900/20 text-red-300" : "bg-red-50 text-red-700"}`}
                    >
                      {record.error}
                    </pre>
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export default CronExecutionHistory;
