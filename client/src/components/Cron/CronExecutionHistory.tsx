/**
 * 定时任务运行历史（Phase 0 / Task 0-2 + Task 2-2）
 *
 * - 全量视图读取 `GET /v1/cron/runs`；按任务视图读取 `GET /v1/cron/:id/history`；
 * - 支持 offset/limit 分页与状态筛选（服务端口径）；
 * - 展示运行日志中的指令快照 prompt（不拿当前任务指令顶替）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConfigStore } from "../../stores/configStore";
import { cronService } from "../../services/backgroundTaskService";
import type { CronRunLogEntry } from "../../api/types/cron";
import type { CronTask } from "../../types";
import RunLogDetailModal from "./RunLogDetailModal";

const CRON_HISTORY_PAGE_SIZE = 20;

interface ExecutionRecord {
  id: string;
  taskId: string;
  taskName: string;
  startTime: string;
  durationMs: number;
  status: "success" | "failed";
  output: string;
  prompt?: string;
  error?: string;
  entry: CronRunLogEntry;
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
  const [selectedJobId, setSelectedJobId] = useState<string>("all");
  const [offset, setOffset] = useState(0);
  const [detailEntry, setDetailEntry] = useState<CronRunLogEntry | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [pageMeta, setPageMeta] = useState({
    total: 0,
    limit: CRON_HISTORY_PAGE_SIZE,
    hasMore: false,
  });

  const taskSignature = tasks
    .map((task) => `${task.id}:${task.lastRun ?? ""}`)
    .join("|");
  const selectedJobExists =
    selectedJobId === "all" || tasks.some((task) => task.id === selectedJobId);
  const effectiveJobId = selectedJobExists ? selectedJobId : "all";

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    if (selectedJobId !== effectiveJobId) {
      setSelectedJobId("all");
      setOffset(0);
    }
  }, [selectedJobId, effectiveJobId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const status: "ok" | "failed" | undefined =
      filter === "failed" ? "failed" : filter === "success" ? "ok" : undefined;
    const params: {
      limit: number;
      offset: number;
      status?: "ok" | "failed";
    } = {
      limit: CRON_HISTORY_PAGE_SIZE,
      offset,
      ...(status ? { status } : {}),
    };
    const request =
      effectiveJobId === "all"
        ? cronService.getRuns(params)
        : cronService.getJobHistory(effectiveJobId, params);
    request
      .then((page) => {
        if (cancelled) return;
        const nextEntries = Array.isArray(page?.entries) ? page.entries : [];
        const pageLimit = page?.limit ?? CRON_HISTORY_PAGE_SIZE;
        const total = page?.total ?? nextEntries.length;
        // 历史变少/任务删除后 offset 越界：回退到最后一页，避免空列表锁死分页
        if (offset > 0 && nextEntries.length === 0 && total > 0) {
          setOffset(
            Math.max(0, Math.floor((total - 1) / pageLimit) * pageLimit),
          );
          return;
        }
        // issue #2330：total=0 时越界 offset 归零并显示空页，避免后续新日志被跳过
        if (offset > 0 && total === 0) {
          setOffset(0);
          setEntries([]);
          setPageMeta({ total: 0, limit: pageLimit, hasMore: false });
          return;
        }
        setEntries(nextEntries);
        setPageMeta({
          total,
          limit: pageLimit,
          hasMore: Boolean(page?.hasMore),
        });
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setEntries([]);
        setPageMeta({
          total: 0,
          limit: CRON_HISTORY_PAGE_SIZE,
          hasMore: false,
        });
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskSignature, effectiveJobId, filter, offset, reloadKey]);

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
      // issue #2108：按语言渲染状态，兼容旧中文 summary
      output: failed
        ? `${t("cron.statusFailed", "Failed")}${entry.error ? `: ${entry.error}` : ""}`
        : entry.summary &&
            entry.summary !== "执行成功" &&
            entry.summary !== "ok"
          ? entry.summary
          : t("cron.historyCompleted", "Completed"),
      prompt: entry.prompt,
      error: entry.error ?? entry.deliveryError,
      entry,
    };
  });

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

  const pageStart = pageMeta.total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + entries.length, pageMeta.total);

  return (
    <div className="p-4">
      <div className="flex items-center justify-between mb-4 gap-2 flex-wrap">
        <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300">
          {t("cron.tabHistory", "Execution History")}
          <span className="ml-1 text-xs text-gray-400">({pageMeta.total})</span>
        </h3>
        <div className="flex items-center gap-2">
          <select
            aria-label={t("cron.filterByTask", "Task")}
            value={effectiveJobId}
            onChange={(e) => {
              setSelectedJobId(e.target.value);
              setOffset(0);
            }}
            className={`px-2 py-1 text-xs rounded border ${
              isDark
                ? "bg-gray-700 border-gray-600 text-gray-200"
                : "bg-white border-gray-200 text-gray-700"
            }`}
          >
            <option value="all">{t("cron.allTasks", "All tasks")}</option>
            {tasks.map((task) => (
              <option key={task.id} value={task.id}>
                {task.name}
              </option>
            ))}
          </select>
          {(["all", "success", "failed"] as const).map((f) => (
            <button
              key={f}
              onClick={() => {
                setFilter(f);
                setOffset(0);
              }}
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

      {loading ? (
        <div className="p-8 text-center text-sm text-gray-400">
          {t("common.loading", "Loading...")}
        </div>
      ) : loadError ? (
        <div className="p-8 text-center space-y-3 text-sm text-red-500">
          <div>{loadError}</div>
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className={`px-3 py-1 text-xs rounded border ${isDark ? "border-gray-600 text-gray-200 hover:bg-gray-700" : "border-gray-300 text-gray-700 hover:bg-gray-50"}`}
          >
            {t("common.retry", "Retry")}
          </button>
        </div>
      ) : records.length === 0 ? (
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
            {t(
              "cron.noHistoryDesc",
              "Records will appear here after tasks run",
            )}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {records.map((record) => (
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
                    <button
                      type="button"
                      onClick={() => setDetailEntry(record.entry)}
                      className={`text-xs underline ${isDark ? "text-blue-400" : "text-blue-600"}`}
                    >
                      {t("settings.logViewerViewDetail")}
                    </button>
                  </div>
                </div>
                {record.prompt && (
                  <pre
                    className={`mt-2 text-xs p-2 rounded whitespace-pre-wrap break-words ${isDark ? "bg-gray-800 text-gray-300" : "bg-white text-gray-600 border border-gray-200"}`}
                  >
                    {record.prompt}
                  </pre>
                )}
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
          ))}
        </div>
      )}

      <div className="flex items-center justify-between mt-4">
        <span className="text-xs text-gray-400">
          {pageStart}–{pageEnd} / {pageMeta.total}
        </span>
        <div className="flex items-center gap-2">
          <button
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - pageMeta.limit))}
            className={`px-3 py-1 text-xs rounded border disabled:opacity-40 ${
              isDark
                ? "border-gray-600 text-gray-300 hover:bg-gray-700"
                : "border-gray-200 text-gray-600 hover:bg-gray-100"
            }`}
          >
            {t("cron.prevPage", "Prev")}
          </button>
          <button
            disabled={!pageMeta.hasMore}
            onClick={() => setOffset(offset + pageMeta.limit)}
            className={`px-3 py-1 text-xs rounded border disabled:opacity-40 ${
              isDark
                ? "border-gray-600 text-gray-300 hover:bg-gray-700"
                : "border-gray-200 text-gray-600 hover:bg-gray-100"
            }`}
          >
            {t("cron.nextPage", "Next")}
          </button>
        </div>
      </div>
      {detailEntry && (
        <RunLogDetailModal
          entry={detailEntry}
          taskName={
            tasks.find((task) => task.id === detailEntry.jobId)?.name ??
            detailEntry.jobId
          }
          onClose={() => setDetailEntry(null)}
        />
      )}
    </div>
  );
}

export default CronExecutionHistory;
