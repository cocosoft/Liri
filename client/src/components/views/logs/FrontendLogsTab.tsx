import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import SearchInput from "../../common/SearchInput";
import { logStore, type FrontendLogEntry } from "../../../utils/logStore";
import { currentLocale, parseDateTimeParam } from "../../../utils/format";
import { useToastStore } from "../../../stores/toastStore";
import { useCopyFeedback } from "../../../hooks/useCopyFeedback";

const FRONTEND_LOGS_LIMIT = 50;
const VALID_FRONTEND_LEVELS: FrontendLogEntry["level"][] = [
  "debug",
  "info",
  "warn",
  "error",
];

export function FrontendLogsTab({ isDark }: { isDark: boolean }) {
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

  const frontendLevelParam = searchParams.get("frontendLevel");
  const frontendLevelFilter = VALID_FRONTEND_LEVELS.includes(
    frontendLevelParam as FrontendLogEntry["level"],
  )
    ? (frontendLevelParam as FrontendLogEntry["level"])
    : "all";
  const frontendModuleFilter = searchParams.get("frontendModule") || "";
  const frontendSearchQuery = searchParams.get("frontendQuery") || "";
  const frontendStartFilter = searchParams.get("frontendStart") || "";
  const frontendEndFilter = searchParams.get("frontendEnd") || "";

  const [frontendLogs, setFrontendLogs] = useState<FrontendLogEntry[]>([]);
  const [frontendLogsTotal, setFrontendLogsTotal] = useState(0);
  const [frontendSearchInput, setFrontendSearchInput] =
    useState(frontendSearchQuery);
  const [frontendOffset, setFrontendOffset] = useState(0);
  const frontendOffsetRef = useRef(0);
  frontendOffsetRef.current = frontendOffset;

  useEffect(() => {
    setFrontendSearchInput(frontendSearchQuery);
  }, [frontendSearchQuery]);

  const frontendLogSnapshot = useSyncExternalStore(
    logStore.subscribe,
    logStore.getSnapshot,
    logStore.getSnapshot,
  );
  const frontendPersistError = useSyncExternalStore(
    logStore.subscribe,
    logStore.getPersistError,
    logStore.getPersistError,
  );

  const fetchFrontendLogs = useCallback(
    (resetOffset = false) => {
      const params = {
        level:
          frontendLevelFilter !== "all"
            ? (frontendLevelFilter as FrontendLogEntry["level"])
            : undefined,
        module: frontendModuleFilter || undefined,
        search: frontendSearchQuery || undefined,
        startTime: parseDateTimeParam(frontendStartFilter),
        endTime: parseDateTimeParam(frontendEndFilter),
        limit: FRONTEND_LOGS_LIMIT,
        offset: resetOffset ? 0 : frontendOffsetRef.current,
      };

      const result = logStore.query(params);

      if (resetOffset) {
        setFrontendLogs(result.logs);
        setFrontendOffset(FRONTEND_LOGS_LIMIT);
      } else {
        setFrontendLogs((prev) => [...prev, ...result.logs]);
        setFrontendOffset((prev) => prev + FRONTEND_LOGS_LIMIT);
      }
      setFrontendLogsTotal(result.total);
    },
    [
      frontendLevelFilter,
      frontendModuleFilter,
      frontendSearchQuery,
      frontendStartFilter,
      frontendEndFilter,
    ],
  );

  useEffect(() => {
    fetchFrontendLogs(true);
  }, [fetchFrontendLogs, frontendLogSnapshot]);

  const handleFrontendSearch = () => {
    setUrlParam("frontendQuery", frontendSearchInput.trim() || null);
  };

  const handleLoadMoreFrontendLogs = () => {
    fetchFrontendLogs(false);
  };

  const handleClearFrontendLogs = () => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(t("logs.clearConfirm"))
    ) {
      return;
    }
    logStore.clear();
    fetchFrontendLogs(true);
  };

  const handleExportFrontendLogs = () => {
    try {
      const result = logStore.query({
        level:
          frontendLevelFilter !== "all"
            ? (frontendLevelFilter as FrontendLogEntry["level"])
            : undefined,
        module: frontendModuleFilter || undefined,
        search: frontendSearchQuery || undefined,
        startTime: parseDateTimeParam(frontendStartFilter),
        endTime: parseDateTimeParam(frontendEndFilter),
        limit: Number.MAX_SAFE_INTEGER,
        offset: 0,
      });
      const payload = {
        exportedAt: new Date().toISOString(),
        filters: {
          level: frontendLevelFilter === "all" ? null : frontendLevelFilter,
          module: frontendModuleFilter || null,
          search: frontendSearchQuery || null,
          startTime: frontendStartFilter || null,
          endTime: frontendEndFilter || null,
        },
        total: result.total,
        logs: result.logs,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `frontend-logs-${Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      addToast("success", t("logs.exportSuccess", { format: "JSON" }));
    } catch (err) {
      addToast(
        "error",
        t("logs.exportFailed"),
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const countFilteredByLevel = (level: FrontendLogEntry["level"]) =>
    logStore.query({
      level,
      module: frontendModuleFilter || undefined,
      search: frontendSearchQuery || undefined,
      startTime: parseDateTimeParam(frontendStartFilter),
      endTime: parseDateTimeParam(frontendEndFilter),
      limit: 1,
      offset: 0,
    }).total;

  const formatFrontendDate = (timestamp: number): string => {
    const date = new Date(timestamp);
    const locale = currentLocale();
    return date.toLocaleString(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  };

  return (
    <>
      <div
        className={`rounded-lg border p-4 mb-6 ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"}`}
      >
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex-1 min-w-[200px]">
            <SearchInput
              value={frontendSearchInput}
              onChange={(value) => {
                setFrontendSearchInput(value);
                if (!value) setUrlParam("frontendQuery", null);
              }}
              onSearch={handleFrontendSearch}
              placeholder={t("logs.frontendSearchPlaceholder")}
              isDark={isDark}
            />
          </div>
          <select
            value={frontendLevelFilter}
            onChange={(e) =>
              setUrlParam(
                "frontendLevel",
                e.target.value === "all" ? null : e.target.value,
              )
            }
            className={`px-3 py-2 text-sm rounded-lg border ${
              isDark
                ? "bg-gray-700 border-gray-600 text-gray-300"
                : "bg-white border-gray-300 text-gray-700"
            } focus:outline-none focus:ring-2 focus:ring-blue-500`}
          >
            <option value="all">{t("logs.allLevels")}</option>
            <option value="debug">Debug</option>
            <option value="info">Info</option>
            <option value="warn">Warning</option>
            <option value="error">Error</option>
          </select>
          <input
            type="text"
            value={frontendModuleFilter}
            onChange={(e) =>
              setUrlParam("frontendModule", e.target.value || null)
            }
            placeholder={t("logs.modulePlaceholder")}
            className={`px-3 py-2 text-sm rounded-lg border flex-1 min-w-[150px] ${
              isDark
                ? "bg-gray-700 border-gray-600 text-gray-300 placeholder-gray-500"
                : "bg-white border-gray-300 text-gray-700 placeholder-gray-400"
            } focus:outline-none focus:ring-2 focus:ring-blue-500`}
          />
          <label
            className={`flex items-center gap-1 text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
          >
            <span>{t("logs.startTime")}</span>
            <input
              type="datetime-local"
              aria-label={t("logs.startTime")}
              value={frontendStartFilter}
              onChange={(e) =>
                setUrlParam("frontendStart", e.target.value || null)
              }
              className={`px-2 py-1.5 text-xs rounded-lg border ${
                isDark
                  ? "bg-gray-700 border-gray-600 text-gray-200"
                  : "bg-white border-gray-300 text-gray-700"
              }`}
            />
          </label>
          <label
            className={`flex items-center gap-1 text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
          >
            <span>{t("logs.endTime")}</span>
            <input
              type="datetime-local"
              aria-label={t("logs.endTime")}
              value={frontendEndFilter}
              onChange={(e) =>
                setUrlParam("frontendEnd", e.target.value || null)
              }
              className={`px-2 py-1.5 text-xs rounded-lg border ${
                isDark
                  ? "bg-gray-700 border-gray-600 text-gray-200"
                  : "bg-white border-gray-300 text-gray-700"
              }`}
            />
          </label>
          <button
            onClick={() => fetchFrontendLogs(true)}
            className={`px-4 py-2 text-sm rounded-lg font-medium ${
              isDark
                ? "bg-blue-600 hover:bg-blue-700 text-white"
                : "bg-blue-600 hover:bg-blue-700 text-white"
            }`}
          >
            {t("common.refresh")}
          </button>
          <button
            onClick={handleClearFrontendLogs}
            className={`px-4 py-2 text-sm rounded-lg font-medium ${
              isDark
                ? "bg-red-600 hover:bg-red-700 text-white"
                : "bg-red-600 hover:bg-red-700 text-white"
            }`}
          >
            {t("logs.clear")}
          </button>
          <button
            onClick={handleExportFrontendLogs}
            className={`px-4 py-2 text-sm rounded-lg font-medium ${
              isDark
                ? "bg-green-600 hover:bg-green-700 text-white"
                : "bg-green-600 hover:bg-green-700 text-white"
            }`}
          >
            {t("settings.logViewerExportJson")}
          </button>
        </div>
        <div className="flex flex-wrap gap-4 mt-3 text-xs">
          <span className={isDark ? "text-gray-400" : "text-gray-500"}>
            {t("logs.frontendTotal", { count: frontendLogsTotal })}
          </span>
          <span className="text-gray-400">|</span>
          <span className="text-gray-400">
            Debug:{" "}
            <span
              data-testid="frontend-level-count-debug"
              className="text-gray-300"
            >
              {countFilteredByLevel("debug")}
            </span>
          </span>
          <span className="text-gray-400">
            Info:{" "}
            <span
              data-testid="frontend-level-count-info"
              className="text-blue-400"
            >
              {countFilteredByLevel("info")}
            </span>
          </span>
          <span className="text-gray-400">
            Warn:{" "}
            <span
              data-testid="frontend-level-count-warn"
              className="text-yellow-400"
            >
              {countFilteredByLevel("warn")}
            </span>
          </span>
          <span className="text-gray-400">
            Error:{" "}
            <span
              data-testid="frontend-level-count-error"
              className="text-red-400"
            >
              {countFilteredByLevel("error")}
            </span>
          </span>
        </div>
      </div>

      {frontendPersistError && (
        <div
          className={`mb-4 p-3 rounded-lg text-sm ${isDark ? "bg-yellow-900/30 text-yellow-300 border border-yellow-800" : "bg-yellow-50 text-yellow-700 border border-yellow-200"}`}
        >
          {t("logs.persistFailed", { error: frontendPersistError })}
        </div>
      )}

      {frontendLogs.length === 0 ? (
        <div
          className={`text-center py-12 ${isDark ? "text-gray-400" : "text-gray-500"}`}
        >
          <p>{t("logs.noFrontendLogs")}</p>
        </div>
      ) : (
        <>
          <div
            className={`space-y-2 ${isDark ? "bg-gray-900" : "bg-white"} rounded-lg border ${isDark ? "border-gray-700" : "border-gray-200"} overflow-hidden`}
          >
            {frontendLogs.map((log) => (
              <div
                key={log.id}
                className={`p-3 border-b ${isDark ? "border-gray-800 hover:bg-gray-800" : "border-gray-100 hover:bg-gray-50"} last:border-b-0`}
              >
                <div className="flex items-start gap-3">
                  <span
                    className={`px-2 py-0.5 text-xs rounded font-medium whitespace-nowrap ${
                      log.level === "debug"
                        ? isDark
                          ? "bg-gray-700 text-gray-300"
                          : "bg-gray-100 text-gray-600"
                        : log.level === "info"
                          ? isDark
                            ? "bg-blue-900/50 text-blue-400"
                            : "bg-blue-50 text-blue-600"
                          : log.level === "warn"
                            ? isDark
                              ? "bg-yellow-900/50 text-yellow-400"
                              : "bg-yellow-50 text-yellow-600"
                            : isDark
                              ? "bg-red-900/50 text-red-400"
                              : "bg-red-50 text-red-600"
                    }`}
                  >
                    {log.level.toUpperCase()}
                  </span>
                  <span
                    className={`text-xs font-medium ${isDark ? "text-purple-400" : "text-purple-600"}`}
                  >
                    {log.module}
                  </span>
                  <span
                    className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                  >
                    {formatFrontendDate(log.timestamp)}
                  </span>
                  <button
                    onClick={() =>
                      void copy(log.id, JSON.stringify(log, null, 2))
                    }
                    className={`ml-auto shrink-0 px-1.5 py-0.5 text-[10px] rounded border ${isDark ? "border-gray-600 text-gray-400 hover:bg-gray-700" : "border-gray-300 text-gray-500 hover:bg-gray-100"}`}
                  >
                    {copyFeedback?.id === log.id
                      ? copyFeedback.ok
                        ? t("logs.copied")
                        : t("logs.copyFailed")
                      : t("common.copy")}
                  </button>
                </div>
                <div
                  className={`mt-1 text-sm ${isDark ? "text-gray-200" : "text-gray-800"}`}
                >
                  {log.message}
                </div>
                {log.data !== undefined && log.data !== null && (
                  <pre
                    className={`mt-2 p-2 text-xs rounded overflow-x-auto ${isDark ? "bg-gray-800 text-gray-300" : "bg-gray-50 text-gray-600"}`}
                  >
                    {typeof log.data === "object"
                      ? JSON.stringify(log.data, null, 2)
                      : String(log.data)}
                  </pre>
                )}
              </div>
            ))}
          </div>

          {frontendLogs.length < frontendLogsTotal && (
            <div className="flex justify-center mt-4">
              <button
                onClick={handleLoadMoreFrontendLogs}
                className={`px-6 py-2 text-sm rounded-lg font-medium ${
                  isDark
                    ? "bg-gray-700 hover:bg-gray-600 text-gray-300"
                    : "bg-gray-100 hover:bg-gray-200 text-gray-700"
                }`}
              >
                {t("logs.loadMore")}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
