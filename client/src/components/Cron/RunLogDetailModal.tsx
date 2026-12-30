import { useTranslation } from "react-i18next";
import type { CronRunLogEntry } from "../../api/types/cron";
import { LogDialog } from "../common/LogDialog";

interface RunLogDetailModalProps {
  entry: CronRunLogEntry | null;
  taskName?: string;
  onClose: () => void;
}

function RunLogDetailModal({
  entry,
  taskName,
  onClose,
}: RunLogDetailModalProps) {
  const { t } = useTranslation();

  if (!entry) return null;

  const formatTs = (ms: number) => new Date(ms).toLocaleString();

  const formatDuration = (ms?: number) => {
    if (!ms) return "—";
    if (ms < 1000) return `${ms}ms`;
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return sec > 0 ? `${m}m ${sec}s` : `${m}m`;
  };

  const deliveryStatusLabel = (status: string): string => {
    switch (status) {
      case "ok":
        return t("cron.deliveryStatusOk", "Delivered");
      case "failed":
        return t("cron.deliveryStatusFailed", "Failed");
      case "skipped":
        return t("cron.deliveryStatusSkipped", "Skipped");
      case "pending":
        return t("cron.deliveryStatusPending", "Pending");
      default:
        return status;
    }
  };

  const getStatusStyle = (status?: string) => {
    if (status === "ok")
      return "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400";
    if (status === "failed")
      return "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400";
    return "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-400";
  };

  return (
    <LogDialog
      open
      onClose={onClose}
      title={t("cron.runDetailTitle", "Execution Detail")}
      titleText={t("cron.runDetailTitle", "Execution Detail")}
      maxWidthClass="max-w-md"
    >
      <div className="p-6 space-y-4">
        {/* 任务名称 */}
        {taskName && (
          <div>
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
              {t("cron.taskName", "Task Name")}
            </label>
            <p className="text-sm text-gray-900 dark:text-gray-100">
              {taskName}
            </p>
          </div>
        )}

        {/* 运行状态 */}
        <div>
          <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
            {t("cron.statusLabel", "Status")}
          </label>
          <span
            className={`inline-block px-2 py-0.5 text-xs rounded-full ${getStatusStyle(entry.status)}`}
          >
            {entry.status === "ok"
              ? t("cron.statusSuccess", "Success")
              : entry.status === "failed"
                ? t("cron.statusFailed", "Failed")
                : entry.status || "—"}
          </span>
        </div>

        {/* 时间与耗时 */}
        <div className="grid grid-cols-2 gap-4">
          {entry.scheduledAtMs !== undefined && (
            <div>
              <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                {t("cron.scheduledAt", "Scheduled At")}
              </label>
              <p className="text-sm text-gray-900 dark:text-gray-100">
                {formatTs(entry.scheduledAtMs)}
              </p>
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
              {t("cron.runAt", "Run At")}
            </label>
            <p className="text-sm text-gray-900 dark:text-gray-100">
              {formatTs(entry.runAtMs)}
            </p>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
              {t("cron.durationLabel", "Duration")}
            </label>
            <p className="text-sm text-gray-900 dark:text-gray-100">
              {formatDuration(entry.durationMs)}
            </p>
          </div>
        </div>

        {/* 模型/Provider */}
        {entry.model && (
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                {t("cron.model", "Model")}
              </label>
              <p className="text-sm text-gray-900 dark:text-gray-100">
                {entry.model}
              </p>
            </div>
            {entry.provider && (
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                  Provider
                </label>
                <p className="text-sm text-gray-900 dark:text-gray-100">
                  {entry.provider}
                </p>
              </div>
            )}
          </div>
        )}

        {/* Token */}
        {(entry.inputTokens !== undefined ||
          entry.outputTokens !== undefined) && (
          <div className="grid grid-cols-2 gap-4">
            {entry.inputTokens !== undefined && (
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                  {t("cron.inputTokens", "Input Tokens")}
                </label>
                <p className="text-sm text-gray-900 dark:text-gray-100">
                  {entry.inputTokens.toLocaleString()}
                </p>
              </div>
            )}
            {entry.outputTokens !== undefined && (
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                  {t("cron.outputTokens", "Output Tokens")}
                </label>
                <p className="text-sm text-gray-900 dark:text-gray-100">
                  {entry.outputTokens.toLocaleString()}
                </p>
              </div>
            )}
          </div>
        )}

        {/* 投递状态 */}
        {entry.deliveryStatus && (
          <div>
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
              {t("cron.deliveryStatus", "Delivery")}
            </label>
            <p className="text-sm text-gray-900 dark:text-gray-100">
              {deliveryStatusLabel(entry.deliveryStatus)}
              {entry.deliveryError && (
                <span className="text-red-500 ml-2">
                  ({entry.deliveryError})
                </span>
              )}
            </p>
          </div>
        )}

        {/* Session */}
        {entry.sessionId && (
          <div>
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
              Session ID
            </label>
            <code className="text-xs px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 font-mono break-all block">
              {entry.sessionId}
            </code>
          </div>
        )}

        {/* 摘要（issue #2108：按语言渲染并兼容旧中文 summary） */}
        {entry.summary && (
          <div>
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
              {t("cron.summaryLabel", "Summary")}
            </label>
            <p className="text-sm text-gray-900 dark:text-gray-100">
              {entry.summary === "执行成功" || entry.summary === "ok"
                ? t("cron.historyCompleted", "Completed")
                : entry.summary.startsWith("执行失败") ||
                    entry.summary === "failed"
                  ? `${t("cron.statusFailed", "Failed")}${entry.error ? `: ${entry.error}` : ""}`
                  : entry.summary}
            </p>
          </div>
        )}

        {/* 错误 */}
        {entry.error && (
          <div>
            <label className="block text-xs font-medium text-red-500 dark:text-red-400 mb-1">
              {t("cron.error", "Error")}
            </label>
            <pre className="text-xs p-2 rounded bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 max-h-40 overflow-y-auto">
              {entry.error}
            </pre>
          </div>
        )}
      </div>
    </LogDialog>
  );
}

export default RunLogDetailModal;
