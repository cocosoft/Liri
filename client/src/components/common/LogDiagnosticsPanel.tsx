import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  LogDiagnosticCheck,
  LogDiagnostics,
} from "../../services/monitorService";
import { currentLocale, formatFileSize } from "../../utils/format";

interface LogDiagnosticsPanelProps {
  diagnostics: LogDiagnostics | null;
  loading: boolean;
  error: string | null;
  isDark: boolean;
  cleaning: boolean;
  onRefresh: () => void;
  onCleanup: () => void;
}

const CHECK_STATUS_CLASS: Record<string, string> = {
  pass: "text-green-600 dark:text-green-400",
  warn: "text-yellow-600 dark:text-yellow-400",
  fail: "text-red-600 dark:text-red-400",
};

const CHECK_LABEL_KEY: Record<string, string> = {
  pass: "logs.diagnosticsCheckPass",
  warn: "logs.diagnosticsCheckWarn",
  fail: "logs.diagnosticsCheckFail",
};

function checkMeta(status: LogDiagnosticCheck["status"]): {
  labelKey: string;
  className: string;
} {
  return {
    labelKey: CHECK_LABEL_KEY[status] ?? "logs.diagnosticsCheckWarn",
    className: CHECK_STATUS_CLASS[status] ?? CHECK_STATUS_CLASS.warn,
  };
}

/** 共享日志诊断面板：摘要 + 保留策略 + 可展开检查项明细 */
export function LogDiagnosticsPanel({
  diagnostics,
  loading,
  error,
  isDark,
  cleaning,
  onRefresh,
  onCleanup,
}: LogDiagnosticsPanelProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  if (!diagnostics && !loading && !error) return null;

  const diagnostic = diagnostics?.diagnostic;
  const checks = Array.isArray(diagnostic?.checks) ? diagnostic.checks : [];
  const retention = diagnostics?.retention;
  const hasPolicy =
    !!retention &&
    (typeof retention.maxTotalBytes === "number" ||
      typeof retention.retentionDays === "number");
  const timestamp =
    diagnostic && diagnostic.timestamp > 0
      ? new Date(diagnostic.timestamp).toLocaleString(currentLocale())
      : "";

  return (
    <div
      className={`mb-4 p-3 rounded-lg border text-xs ${
        isDark
          ? "border-gray-700 bg-gray-800 text-gray-300"
          : "border-gray-200 bg-white text-gray-600"
      }`}
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium">{t("logs.diagnosticsTitle")}</span>
        {loading && <span>{t("common.loading")}</span>}
        {error && (
          <span className={isDark ? "text-red-400" : "text-red-600"}>
            {error}
          </span>
        )}
        {diagnostics && diagnostic ? (
          <>
            <span
              className={
                diagnostic.overall === "healthy"
                  ? "text-green-600 dark:text-green-400"
                  : diagnostic.overall === "degraded"
                    ? "text-yellow-600 dark:text-yellow-400"
                    : "text-red-600 dark:text-red-400"
              }
            >
              {t(
                diagnostic.overall === "healthy"
                  ? "logs.diagnosticsHealthy"
                  : diagnostic.overall === "degraded"
                    ? "logs.diagnosticsDegraded"
                    : "logs.diagnosticsUnhealthy",
              )}
            </span>
            <span>
              {t("logs.diagnosticsFiles", {
                count: diagnostics.files?.length ?? 0,
              })}
            </span>
            <span>
              {t("logs.diagnosticsSize", {
                size: formatFileSize(diagnostics.totalBytes ?? 0),
              })}
            </span>
            <span>
              {t("logs.diagnosticsErrors", {
                count: diagnostic.stats?.errorCount ?? 0,
              })}
            </span>
            <span>
              {t("logs.diagnosticsRotated", {
                count: diagnostics.rotatedCount ?? 0,
                max: retention?.maxRotatedLogs ?? 0,
              })}
            </span>
          </>
        ) : (
          diagnostics && (
            <span className={isDark ? "text-yellow-400" : "text-yellow-600"}>
              {t("logs.diagnosticsUnavailable")}
            </span>
          )
        )}
        <button
          type="button"
          onClick={onCleanup}
          disabled={cleaning || loading}
          className={`ml-auto px-2 py-1 rounded border disabled:opacity-50 ${isDark ? "border-red-700 text-red-300 hover:bg-gray-700" : "border-red-200 text-red-600 hover:bg-red-50"}`}
        >
          {cleaning ? t("logs.cleanupRunning") : t("logs.cleanupExpired")}
        </button>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className={`px-2 py-1 rounded border disabled:opacity-50 ${isDark ? "border-gray-600 hover:bg-gray-700" : "border-gray-300 hover:bg-gray-50"}`}
        >
          {t("security.auditRefresh")}
        </button>
      </div>

      {diagnostic && (timestamp || hasPolicy || checks.length > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          {timestamp && (
            <span>{t("logs.diagnosticsTimestamp", { time: timestamp })}</span>
          )}
          {hasPolicy && retention && (
            <span>
              {t("logs.diagnosticsPolicy", {
                maxFile: formatFileSize(retention.maxFileSizeBytes ?? 0),
                maxTotal: formatFileSize(retention.maxTotalBytes ?? 0),
                days: retention.retentionDays ?? 0,
              })}
            </span>
          )}
          {checks.length > 0 && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
              className={`underline ${isDark ? "text-blue-400" : "text-blue-600"}`}
            >
              {t("logs.diagnosticsChecks", { count: checks.length })}
            </button>
          )}
        </div>
      )}

      {expanded && checks.length > 0 && (
        <ul className="mt-2 space-y-1">
          {checks.map((check, index) => {
            const meta = checkMeta(check.status);
            return (
              <li
                key={`${check.name}-${index}`}
                className="flex flex-wrap items-baseline gap-2"
              >
                <span className={`font-medium ${meta.className}`}>
                  {t(meta.labelKey)}
                </span>
                <span className="font-medium">{check.name}</span>
                <span className={isDark ? "text-gray-400" : "text-gray-500"}>
                  {check.message}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
