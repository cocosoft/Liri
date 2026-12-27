import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { monitorService } from "../../../services/monitorService";
import { LogToolbar } from "../../common/LogToolbar";
import { formatDateKeyInTimeZone } from "../../../utils/format";
import { useCopyFeedback } from "../../../hooks/useCopyFeedback";
import { useToastStore } from "../../../stores/toastStore";

const RUN_LOGS_LIMIT = 50;

export function RunLogsTab({
  isDark,
  appTimeZone,
}: {
  isDark: boolean;
  appTimeZone: string;
}) {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const { feedback: copyFeedback, copy } = useCopyFeedback();
  const [searchParams, setSearchParams] = useSearchParams();
  const setUrlParam = useCallback(
    (key: string, value: string | null) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const defaultRunLogDate = formatDateKeyInTimeZone(new Date(), appTimeZone);
  const runDateParam = searchParams.get("runDate") || "";
  const runLogDate = /^\d{4}-\d{2}-\d{2}$/.test(runDateParam)
    ? runDateParam
    : defaultRunLogDate;
  const runLogSessionId = searchParams.get("runSession") || "";

  const [runLogs, setRunLogs] = useState<Array<Record<string, unknown>>>([]);
  const [runLogsTotal, setRunLogsTotal] = useState(0);
  const [runLogsOffset, setRunLogsOffset] = useState(0);
  const [runLogsLoading, setRunLogsLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [runLogsError, setRunLogsError] = useState<string | null>(null);
  const runLogsSeqRef = useRef(0);
  const runLogsAbortRef = useRef<AbortController | null>(null);
  const runLogDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runLogsStartedRef = useRef(false);

  const fetchRunLogs = useCallback(
    async (offset = 0) => {
      if (runLogDebounceRef.current) {
        clearTimeout(runLogDebounceRef.current);
        runLogDebounceRef.current = null;
      }
      const seq = ++runLogsSeqRef.current;
      runLogsAbortRef.current?.abort();
      const controller = new AbortController();
      runLogsAbortRef.current = controller;
      setRunLogsLoading(true);
      setRunLogsError(null);
      try {
        const result = await monitorService.getRunLogs({
          date: runLogDate,
          sessionId: runLogSessionId.trim() || undefined,
          limit: RUN_LOGS_LIMIT,
          offset,
          signal: controller.signal,
        });
        if (seq !== runLogsSeqRef.current || controller.signal.aborted) return;
        setRunLogs(result.entries);
        setRunLogsTotal(result.total);
        setRunLogsOffset(offset);
      } catch (err) {
        if (seq !== runLogsSeqRef.current || controller.signal.aborted) return;
        const status =
          typeof err === "object" && err !== null && "status" in err
            ? (err as { status?: number }).status
            : undefined;
        setRunLogsError(
          status === 404
            ? t("logs.runLogsUnsupported")
            : err instanceof Error
              ? err.message
              : String(err),
        );
      } finally {
        if (seq === runLogsSeqRef.current) setRunLogsLoading(false);
      }
    },
    [runLogDate, runLogSessionId, t],
  );

  useEffect(() => {
    const delay = runLogsStartedRef.current ? 250 : 0;
    runLogsStartedRef.current = true;
    const timer = setTimeout(() => {
      runLogDebounceRef.current = null;
      void fetchRunLogs(0);
    }, delay);
    runLogDebounceRef.current = timer;
    return () => {
      clearTimeout(timer);
      if (runLogDebounceRef.current === timer) {
        runLogDebounceRef.current = null;
      }
    };
  }, [fetchRunLogs]);

  useEffect(
    () => () => {
      if (runLogDebounceRef.current) clearTimeout(runLogDebounceRef.current);
      runLogsAbortRef.current?.abort();
    },
    [],
  );

  const handleExportRunLogs = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const sessionId = runLogSessionId.trim() || undefined;
      const result = await monitorService.getRunLogs({
        date: runLogDate,
        sessionId,
        limit: 1000,
        offset: 0,
      });
      const payload = {
        exportedAt: new Date().toISOString(),
        filters: {
          date: runLogDate,
          sessionId: sessionId ?? null,
        },
        total: result.total,
        truncated: result.total > result.entries.length,
        entries: result.entries,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `run-logs-${runLogDate}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      addToast("success", t("logs.exportSuccess", { format: "JSON" }));
    } catch (err) {
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? (err as { status?: number }).status
          : undefined;
      addToast(
        "error",
        t("logs.runLogsLoadFailed"),
        status === 404
          ? t("logs.runLogsUnsupported")
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <LogToolbar
        isDark={isDark}
        className="mb-4"
        ariaLabel={t("settings.logViewerTabRunLogs")}
      >
        <div className="flex flex-wrap items-center gap-3">
          <label
            className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
          >
            {t("logs.runLogsDate")}
            <input
              type="date"
              value={runLogDate}
              onChange={(e) => setUrlParam("runDate", e.target.value || null)}
              className={`ml-2 px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200" : "bg-white border-gray-300 text-gray-700"}`}
            />
          </label>
          <input
            type="text"
            value={runLogSessionId}
            onChange={(e) => setUrlParam("runSession", e.target.value || null)}
            placeholder={t("logs.runLogsSessionPlaceholder")}
            className={`flex-1 min-w-[180px] px-3 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200 placeholder-gray-500" : "bg-white border-gray-300 text-gray-700 placeholder-gray-400"}`}
          />
          <button
            onClick={() => void fetchRunLogs(0)}
            disabled={runLogsLoading}
            className="px-4 py-2 text-sm rounded-lg font-medium bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
          >
            {runLogsLoading ? t("common.loading") : t("security.auditRefresh")}
          </button>
          <button
            onClick={() => void handleExportRunLogs()}
            disabled={exporting || runLogsLoading}
            className="px-4 py-2 text-sm rounded-lg font-medium bg-green-600 hover:bg-green-700 text-white disabled:opacity-50"
          >
            {exporting
              ? t("logs.exporting")
              : t("settings.logViewerExportJson")}
          </button>
          <span
            className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
          >
            {t("logs.runLogsCount", { count: runLogsTotal })}
          </span>
        </div>
      </LogToolbar>

      {runLogsError && (
        <div
          className={`mb-4 p-3 rounded-lg text-sm ${isDark ? "bg-red-900/30 text-red-400 border border-red-800" : "bg-red-50 text-red-600 border border-red-200"}`}
        >
          {t("logs.runLogsLoadFailed")}: {runLogsError}
        </div>
      )}

      {runLogsLoading ? (
        <div
          className={`text-center py-12 ${isDark ? "text-gray-400" : "text-gray-500"}`}
        >
          {t("common.loading")}
        </div>
      ) : runLogsError ? null : runLogs.length === 0 ? (
        <div
          className={`text-center py-12 ${isDark ? "text-gray-400" : "text-gray-500"}`}
        >
          {t("logs.runLogsEmpty")}
        </div>
      ) : (
        <div
          className={`space-y-2 ${isDark ? "bg-gray-900" : "bg-white"} rounded-lg border ${isDark ? "border-gray-700" : "border-gray-200"} p-3`}
        >
          {runLogs.map((entry, index) => {
            const entryKey = `${String(entry.runId ?? runLogDate)}-${index}`;
            return (
              <div
                key={entryKey}
                className={`p-3 rounded-lg ${isDark ? "bg-gray-800" : "bg-gray-50"}`}
              >
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <span
                    className={`px-1.5 py-0.5 rounded font-mono ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-200 text-gray-700"}`}
                  >
                    {String(entry.type ?? "run")}
                  </span>
                  <span className="font-mono text-blue-500">
                    {String(entry.sessionId ?? "-")}
                  </span>
                  <span className={isDark ? "text-gray-400" : "text-gray-500"}>
                    {String(entry.startedAt ?? entry.ts ?? "")}
                  </span>
                  <span className={isDark ? "text-gray-400" : "text-gray-500"}>
                    {String(entry.reason ?? entry.status ?? "")}
                  </span>
                  <button
                    onClick={() =>
                      void copy(entryKey, JSON.stringify(entry, null, 2))
                    }
                    className={`ml-auto shrink-0 px-1.5 py-0.5 text-[10px] rounded border ${isDark ? "border-gray-600 text-gray-400 hover:bg-gray-700" : "border-gray-300 text-gray-500 hover:bg-gray-100"}`}
                  >
                    {copyFeedback?.id === entryKey
                      ? copyFeedback.ok
                        ? t("logs.copied")
                        : t("logs.copyFailed")
                      : t("common.copy")}
                  </button>
                </div>
                {typeof entry.prompt === "string" && entry.prompt && (
                  <pre
                    className={`mt-2 text-xs p-2 rounded whitespace-pre-wrap break-words ${isDark ? "bg-gray-900 text-gray-300" : "bg-white text-gray-600 border border-gray-200"}`}
                  >
                    {entry.prompt}
                  </pre>
                )}
                <details className="mt-2 text-xs">
                  <summary
                    className={`cursor-pointer ${isDark ? "text-gray-400" : "text-gray-500"}`}
                  >
                    JSON
                  </summary>
                  <pre
                    className={`mt-1 p-2 rounded overflow-auto max-h-64 ${isDark ? "bg-gray-900 text-gray-300" : "bg-white text-gray-700 border border-gray-200"}`}
                  >
                    {JSON.stringify(entry, null, 2)}
                  </pre>
                </details>
              </div>
            );
          })}
          <div className="flex items-center justify-end gap-2 pt-2 text-xs">
            <button
              disabled={runLogsOffset === 0 || runLogsLoading}
              onClick={() =>
                void fetchRunLogs(Math.max(0, runLogsOffset - RUN_LOGS_LIMIT))
              }
              className={`px-3 py-1 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-100"}`}
            >
              {t("logs.runLogsPrev")}
            </button>
            <span className={isDark ? "text-gray-400" : "text-gray-500"}>
              {runLogsOffset + 1}–
              {Math.min(runLogsOffset + runLogs.length, runLogsTotal)} /{" "}
              {runLogsTotal}
            </span>
            <button
              disabled={
                runLogsOffset + runLogs.length >= runLogsTotal || runLogsLoading
              }
              onClick={() => void fetchRunLogs(runLogsOffset + RUN_LOGS_LIMIT)}
              className={`px-3 py-1 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-100"}`}
            >
              {t("logs.runLogsNext")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
