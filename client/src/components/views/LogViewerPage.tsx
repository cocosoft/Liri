import {
  useEffect,
  useState,
  useCallback,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useConfigStore } from "../../stores/configStore";
import { monitorService } from "../../services/monitorService";
import { configService } from "../../services/configService";
import type { LogEntry, LogSource } from "../../types";
import type { LogDiagnostics } from "../../services/monitorService";
import SearchInput from "../common/SearchInput";
import LogViewer from "../common/LogViewer";
import { LogDiagnosticsPanel } from "../common/LogDiagnosticsPanel";
import { LogToolbar } from "../common/LogToolbar";
import { OTELSpanViewer } from "../common/OTELSpanViewer";
import { OTELTraceViewer } from "../common/OTELTraceViewer";
import SecurityDashboard from "./SecurityDashboard";
import { createLogger } from "@/utils/logger";
import { ENABLE_TRACE_REDESIGN } from "@/constants/ui";
import { useLogQuery } from "../../hooks/useLogQuery";
import { useToastStore } from "../../stores/toastStore";
import { useSessionStore } from "../../stores/sessionStore";
import { formatFileSize, parseDateTimeParam } from "../../utils/format";
import { DEFAULT_TIMEZONE } from "../../constants/locale";
import { FrontendLogsTab } from "./logs/FrontendLogsTab";
import { SessionsTab } from "./logs/SessionsTab";
import { RunLogsTab } from "./logs/RunLogsTab";

const logger = createLogger("components:logViewer");

type TabType =
  "logs" | "frontend" | "sessions" | "runlogs" | "security" | "otel";

interface LiveLogFilters {
  level: string;
  source: LogSource;
  search: string;
  traceId: string;
  module: string;
  startTime: string;
  endTime: string;
}

function LogViewerPage() {
  const { t } = useTranslation();
  const config = useConfigStore((s) => s.config);
  const isDark = config.theme === "dark";
  const navigate = useNavigate();
  const addToast = useToastStore((s) => s.addToast);
  const [searchParams, setSearchParams] = useSearchParams();
  const searchInputRef = useRef<HTMLInputElement>(null);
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

  // T2-3：Tab/筛选/搜索/Trace 以 URL query 为单一事实源，支持前进后退与深链
  const tabParam = searchParams.get("tab");
  const activeTab: TabType = (
    ["logs", "frontend", "sessions", "runlogs", "security", "otel"] as TabType[]
  ).includes(tabParam as TabType)
    ? (tabParam as TabType)
    : "logs";
  const setActiveTab = useCallback(
    (tab: TabType) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (tab === "logs") next.delete("tab");
          else next.set("tab", tab);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const levelParam = searchParams.get("level");
  const levelFilter =
    levelParam && ["debug", "info", "warn", "error"].includes(levelParam)
      ? levelParam
      : "all";
  const setLevelFilter = useCallback(
    (value: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value && value !== "all") next.set("level", value);
          else next.delete("level");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const sourceParam = searchParams.get("source");
  const sourceFilter: LogSource = (
    ["logger", "structured", "otel", "llm"] as LogSource[]
  ).includes(sourceParam as LogSource)
    ? (sourceParam as LogSource)
    : "all";
  const setSourceFilter = useCallback(
    (value: LogSource) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value && value !== "all") next.set("source", value);
          else next.delete("source");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const searchQuery = searchParams.get("q") || "";
  const setSearchQuery = useCallback(
    (value: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set("q", value);
          else next.delete("q");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const selectedLogId = searchParams.get("logId") || null;
  const setSelectedLogId = useCallback(
    (value: string | null) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set("logId", value);
          else next.delete("logId");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const openTraceInOtel = useCallback(
    (traceId: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("tab", "otel");
          next.set("traceId", traceId);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const openSessionInChat = useCallback(
    async (sessionId: string) => {
      try {
        await useSessionStore.getState().switchSession(sessionId);
        navigate("/chat");
      } catch (err) {
        addToast(
          "error",
          t("logs.openSessionFailed"),
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [addToast, navigate, t],
  );

  const moduleFilter = searchParams.get("module") || "";
  const startTimeFilter = searchParams.get("startTime") || "";
  const endTimeFilter = searchParams.get("endTime") || "";

  const traceIdFilter = searchParams.get("traceId") || "";
  const setTraceIdFilter = useCallback(
    (value: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set("traceId", value);
          else next.delete("traceId");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const configuredTimeZone =
    typeof config.timezone === "string" ? config.timezone.trim() : "";
  const appTimeZone = configuredTimeZone || DEFAULT_TIMEZONE;

  // 系统日志统一查询模型（请求序号/Abort/防抖/游标分页/三态）
  const [checkpointLogEnabled, setCheckpointLogEnabled] = useState(false);
  const [checkpointLogLoading, setCheckpointLogLoading] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);

  const logQuery = useLogQuery<
    LogEntry,
    {
      level: string;
      source: LogSource;
      search: string;
      traceId: string;
      module: string;
      startTime: string;
      endTime: string;
    }
  >({
    enabled: activeTab === "logs",
    filters: {
      level: levelFilter,
      source: sourceFilter,
      search: searchQuery,
      traceId: traceIdFilter,
      module: moduleFilter,
      startTime: startTimeFilter,
      endTime: endTimeFilter,
    },
    fetchPage: async ({ filters, limit, offset, cursor, signal }) => {
      return monitorService.getLogs({
        level:
          filters.level !== "all"
            ? (filters.level as LogEntry["level"])
            : undefined,
        source: filters.source !== "all" ? filters.source : undefined,
        search: filters.search || undefined,
        traceId: filters.traceId || undefined,
        module: filters.module.trim() || undefined,
        startTime: parseDateTimeParam(filters.startTime),
        endTime: parseDateTimeParam(filters.endTime),
        limit,
        offset,
        cursor,
        signal,
      });
    },
    limit: 50,
    debounceMs: 250,
    getKey: (log) => log.id,
  });

  // 实时日志流（T1-1）：跟随/暂停/新日志计数/断线重连
  const [liveFollowing, setLiveFollowing] = useState(true);
  const [pendingLogCount, setPendingLogCount] = useState(0);
  const [liveStatus, setLiveStatus] = useState<
    "connecting" | "live" | "disconnected"
  >("connecting");
  const [liveError, setLiveError] = useState<string | null>(null);
  const liveFollowingRef = useRef(true);
  liveFollowingRef.current = liveFollowing;
  const logQueryRef = useRef(logQuery);
  logQueryRef.current = logQuery;
  const pendingLogsRef = useRef<LogEntry[]>([]);
  const currentLiveFilters: LiveLogFilters = {
    level: levelFilter,
    source: sourceFilter,
    search: searchQuery,
    traceId: traceIdFilter,
    module: moduleFilter,
    startTime: startTimeFilter,
    endTime: endTimeFilter,
  };
  const [liveFilters, setLiveFilters] =
    useState<LiveLogFilters>(currentLiveFilters);
  const liveFilterKey = JSON.stringify(currentLiveFilters);
  const liveFilterKeyRef = useRef(liveFilterKey);
  useEffect(() => {
    if (liveFilterKeyRef.current === liveFilterKey) return;
    const timer = setTimeout(() => {
      liveFilterKeyRef.current = liveFilterKey;
      setLiveFilters({
        level: levelFilter,
        source: sourceFilter,
        search: searchQuery,
        traceId: traceIdFilter,
        module: moduleFilter,
        startTime: startTimeFilter,
        endTime: endTimeFilter,
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [
    liveFilterKey,
    levelFilter,
    sourceFilter,
    searchQuery,
    traceIdFilter,
    moduleFilter,
    startTimeFilter,
    endTimeFilter,
  ]);
  const { isLoading: logsLoading, prependLiveLogs } = logQuery;
  const [diagnostics, setDiagnostics] = useState<LogDiagnostics | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [cleaningLogs, setCleaningLogs] = useState(false);
  const loadDiagnostics = useCallback(async () => {
    setDiagnosticsLoading(true);
    setDiagnosticsError(null);
    try {
      const result = await monitorService.getLogDiagnostics();
      const valid =
        result &&
        typeof result === "object" &&
        result.diagnostic &&
        Array.isArray(result.files) &&
        result.retention &&
        typeof result.totalBytes === "number" &&
        typeof result.rotatedCount === "number";
      if (!valid) {
        setDiagnostics(null);
        setDiagnosticsError(t("logs.diagnosticsUnavailable"));
        return;
      }
      setDiagnostics(result);
    } catch (err) {
      setDiagnostics(null);
      setDiagnosticsError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiagnosticsLoading(false);
    }
  }, [t]);
  useEffect(() => {
    if (activeTab === "logs") void loadDiagnostics();
  }, [activeTab, loadDiagnostics]);
  const handleCleanupLogs = useCallback(async () => {
    if (!window.confirm(t("logs.cleanupConfirm"))) return;
    setCleaningLogs(true);
    try {
      const result = await monitorService.cleanupLogs();
      if (result.deleted > 0) {
        addToast(
          "success",
          t("logs.cleanupDone", { count: result.deleted }),
          t("logs.cleanupBytes", { size: formatFileSize(result.bytesFreed) }),
        );
      } else {
        addToast("info", t("logs.cleanupNone"), "");
      }
      await loadDiagnostics();
    } catch (err) {
      addToast(
        "error",
        t("logs.cleanupFailed"),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setCleaningLogs(false);
    }
  }, [addToast, loadDiagnostics, t]);
  useEffect(() => {
    if (activeTab !== "logs") {
      setLiveStatus("connecting");
      return;
    }
    let disposed = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    pendingLogsRef.current = [];
    setPendingLogCount(0);
    setLiveError(null);
    setLiveStatus("connecting");

    const start = (): void => {
      if (disposed) return;
      setLiveStatus("connecting");
      const level =
        liveFilters.level !== "all"
          ? (liveFilters.level as LogEntry["level"])
          : undefined;
      const source =
        liveFilters.source !== "all" ? liveFilters.source : undefined;
      const search = liveFilters.search || undefined;
      const traceId = liveFilters.traceId || undefined;
      const module = liveFilters.module.trim() || undefined;
      const startTime = parseDateTimeParam(liveFilters.startTime);
      const endTime = parseDateTimeParam(liveFilters.endTime);
      monitorService
        .streamLogs(
          { level, source, search, traceId, module, startTime, endTime },
          {
            onConnected: () => {
              if (disposed) return;
              attempt = 0;
              setLiveStatus("live");
              setLiveError(null);
            },
            onLog: (entry) => {
              if (disposed) return;
              const query = logQueryRef.current;
              if (query.isLoading || !liveFollowingRef.current) {
                pendingLogsRef.current.push(entry);
                setPendingLogCount(pendingLogsRef.current.length);
                return;
              }
              query.prependLiveLogs([entry]);
            },
            onError: (message) => {
              if (disposed) return;
              setLiveStatus("disconnected");
              setLiveError(message);
              if (retryTimer) return;
              const delay = Math.min(3000 * Math.pow(2, attempt), 15000);
              attempt += 1;
              retryTimer = setTimeout(() => {
                retryTimer = null;
                start();
              }, delay);
            },
          },
        )
        .then((c) => {
          if (disposed) c.abort();
          else controller = c;
        })
        .catch((err: unknown) => {
          if (disposed) return;
          setLiveStatus("disconnected");
          setLiveError(err instanceof Error ? err.message : String(err));
          if (retryTimer) return;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            start();
          }, 3000);
        });
    };
    start();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      controller?.abort();
    };
  }, [activeTab, liveFilters]);

  useEffect(() => {
    if (
      activeTab !== "logs" ||
      !logQuery.hasLoaded ||
      logsLoading ||
      !selectedLogId
    ) {
      return;
    }
    if (!logQuery.logs.some((log) => log.id === selectedLogId)) {
      setSelectedLogId(null);
    }
  }, [
    activeTab,
    logQuery.hasLoaded,
    logsLoading,
    logQuery.logs,
    selectedLogId,
    setSelectedLogId,
  ]);

  useEffect(() => {
    if (logsLoading || !liveFollowing) return;
    if (pendingLogsRef.current.length === 0) return;
    const pending = pendingLogsRef.current;
    pendingLogsRef.current = [];
    setPendingLogCount(0);
    prependLiveLogs(pending);
  }, [logsLoading, liveFollowing, prependLiveLogs]);

  useEffect(() => {
    // P2（08-09）：加载检查点日志开关状态
    configService
      .get("checkpointLog")
      .then((val) => {
        setCheckpointLogEnabled(val === true);
      })
      .catch(() => {});
  }, []);

  const handleSearch = () => {
    logQuery.retry();
  };

  const handleExportLogs = async (format: "json" | "csv", raw = false) => {
    if (exportingFormat) return;
    if (
      raw &&
      typeof window !== "undefined" &&
      !window.confirm(t("logs.rawExportConfirm"))
    ) {
      return;
    }
    const exportKey = raw ? "json-raw" : format;
    setExportingFormat(exportKey);
    try {
      const blob = await monitorService.exportLogs({
        format,
        level: levelFilter !== "all" ? levelFilter : undefined,
        source: sourceFilter !== "all" ? sourceFilter : undefined,
        search: searchQuery || undefined,
        traceId: traceIdFilter || undefined,
        module: moduleFilter.trim() || undefined,
        startTime: parseDateTimeParam(startTimeFilter),
        endTime: parseDateTimeParam(endTimeFilter),
        ...(raw ? { raw: true, confirmRaw: true } : {}),
      });

      const filename = `logs-${Date.now()}.${format}`;
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      addToast("success", t("logs.exportSuccess", { format }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      logger.error("导出日志失败", e);
      addToast("error", t("logs.exportFailed"), message);
    } finally {
      setExportingFormat(null);
    }
  };

  const tabs = [
    { key: "logs" as TabType, label: t("settings.logViewerTabLogs") },
    { key: "frontend" as TabType, label: t("settings.logViewerTabFrontend") },
    { key: "sessions" as TabType, label: t("settings.logViewerTabSessions") },
    { key: "runlogs" as TabType, label: t("settings.logViewerTabRunLogs") },
    { key: "security" as TabType, label: t("settings.securityLog") },
    { key: "otel" as TabType, label: t("settings.logViewerTabOtel") },
  ];

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (activeTab !== "logs") return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab]);

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    setActiveTab(nextTab.key);
    const buttons =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]',
      );
    buttons?.[nextIndex]?.focus();
  };

  return (
    <div
      className={`flex-1 overflow-y-auto ${isDark ? "bg-gray-900" : "bg-gray-50"}`}
    >
      <div className="max-w-7xl mx-auto w-full p-6">
        {/* 标签页切换 */}
        <div
          className="flex gap-2 mb-6"
          role="tablist"
          aria-label={t("logs.tabsLabel")}
        >
          {tabs.map((tab, index) => (
            <button
              key={tab.key}
              id={`logs-tab-${tab.key}`}
              role="tab"
              aria-selected={activeTab === tab.key}
              aria-controls={`logs-panel-${tab.key}`}
              tabIndex={activeTab === tab.key ? 0 : -1}
              onClick={() => setActiveTab(tab.key)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === tab.key
                  ? isDark
                    ? "bg-blue-600 text-white"
                    : "bg-blue-600 text-white"
                  : isDark
                    ? "bg-gray-800 text-gray-400 hover:bg-gray-700"
                    : "bg-white text-gray-600 hover:bg-gray-100 border border-gray-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div
          role="tabpanel"
          id={`logs-panel-${activeTab}`}
          aria-labelledby={`logs-tab-${activeTab}`}
        >
          {/* 系统日志标签 */}
          {activeTab === "logs" && (
            <>
              <LogToolbar
                isDark={isDark}
                className="mb-6"
                ariaLabel={t("settings.logViewerTabLogs")}
              >
                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex-1 min-w-[200px]">
                    <SearchInput
                      inputRef={searchInputRef}
                      value={searchQuery}
                      onChange={setSearchQuery}
                      onSearch={handleSearch}
                      placeholder={t("settings.logViewerSearchPlaceholder")}
                      isDark={isDark}
                    />
                  </div>
                  <select
                    value={levelFilter}
                    onChange={(e) => setLevelFilter(e.target.value)}
                    className={`px-3 py-2 text-sm rounded-lg border ${
                      isDark
                        ? "bg-gray-700 border-gray-600 text-gray-300"
                        : "bg-white border-gray-300 text-gray-700"
                    } focus:outline-none focus:ring-2 focus:ring-blue-500`}
                  >
                    <option value="all">
                      {t("settings.logViewerLevelAll")}
                    </option>
                    <option value="debug">Debug</option>
                    <option value="info">Info</option>
                    <option value="warn">Warning</option>
                    <option value="error">Error</option>
                  </select>
                  <select
                    value={sourceFilter}
                    onChange={(e) =>
                      setSourceFilter(e.target.value as LogSource)
                    }
                    className={`px-3 py-2 text-sm rounded-lg border ${
                      isDark
                        ? "bg-gray-700 border-gray-600 text-gray-300"
                        : "bg-white border-gray-300 text-gray-700"
                    } focus:outline-none focus:ring-2 focus:ring-blue-500`}
                  >
                    <option value="all">
                      {t("settings.logViewerSourceAll")}
                    </option>
                    <option value="logger">
                      {t("settings.logViewerSourceLogger")}
                    </option>
                    <option value="structured">
                      {t("settings.logViewerSourceStructured")}
                    </option>
                    <option value="otel">
                      {t("settings.logViewerSourceOtel")}
                    </option>
                    <option value="llm">
                      {t("settings.logViewerSourceLlm")}
                    </option>
                  </select>
                  <input
                    type="text"
                    aria-label={t("logs.modulePlaceholder")}
                    value={moduleFilter}
                    onChange={(e) =>
                      setUrlParam("module", e.target.value || null)
                    }
                    placeholder={t("logs.modulePlaceholder")}
                    className={`px-3 py-2 text-sm rounded-lg border w-36 ${
                      isDark
                        ? "bg-gray-700 border-gray-600 text-gray-300 placeholder-gray-500"
                        : "bg-white border-gray-300 text-gray-700 placeholder-gray-400"
                    } focus:outline-none focus:ring-2 focus:ring-blue-500`}
                  />
                  <input
                    type="text"
                    aria-label={t("logs.traceIdPlaceholder")}
                    value={traceIdFilter}
                    onChange={(e) =>
                      setUrlParam("traceId", e.target.value || null)
                    }
                    placeholder={t("logs.traceIdPlaceholder")}
                    className={`px-3 py-2 text-sm rounded-lg border w-36 ${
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
                      value={startTimeFilter}
                      onChange={(e) =>
                        setUrlParam("startTime", e.target.value || null)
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
                      value={endTimeFilter}
                      onChange={(e) =>
                        setUrlParam("endTime", e.target.value || null)
                      }
                      className={`px-2 py-1.5 text-xs rounded-lg border ${
                        isDark
                          ? "bg-gray-700 border-gray-600 text-gray-200"
                          : "bg-white border-gray-300 text-gray-700"
                      }`}
                    />
                  </label>
                  {traceIdFilter && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border ${isDark ? "border-blue-700 bg-blue-900/30 text-blue-300" : "border-blue-200 bg-blue-50 text-blue-700"}`}
                      title={traceIdFilter}
                    >
                      {t("logs.traceFilter", {
                        traceId: traceIdFilter.slice(0, 12),
                      })}
                      <button
                        onClick={() => setTraceIdFilter("")}
                        aria-label={t("logs.clearTraceFilter")}
                        className="hover:opacity-70"
                      >
                        ×
                      </button>
                    </span>
                  )}
                  <button
                    onClick={() => logQuery.retry()}
                    disabled={logQuery.isLoading}
                    className={`px-4 py-2 text-sm rounded-lg font-medium ${
                      isDark
                        ? "bg-blue-600 hover:bg-blue-700 text-white"
                        : "bg-blue-600 hover:bg-blue-700 text-white"
                    } disabled:opacity-50`}
                  >
                    {logQuery.isLoading
                      ? t("settings.logViewerRefreshing")
                      : t("settings.logViewerRefresh")}
                  </button>
                  <button
                    onClick={() => void handleExportLogs("json")}
                    disabled={logQuery.isLoading || exportingFormat !== null}
                    className={`px-4 py-2 text-sm rounded-lg font-medium ${
                      isDark
                        ? "bg-green-600 hover:bg-green-700 text-white"
                        : "bg-green-600 hover:bg-green-700 text-white"
                    } disabled:opacity-50`}
                  >
                    {exportingFormat === "json"
                      ? t("logs.exporting")
                      : t("settings.logViewerExportJson")}
                  </button>
                  <button
                    onClick={() => void handleExportLogs("csv")}
                    disabled={logQuery.isLoading || exportingFormat !== null}
                    className={`px-4 py-2 text-sm rounded-lg font-medium ${
                      isDark
                        ? "bg-green-600 hover:bg-green-700 text-white"
                        : "bg-green-600 hover:bg-green-700 text-white"
                    } disabled:opacity-50`}
                  >
                    {exportingFormat === "csv"
                      ? t("logs.exporting")
                      : t("settings.logViewerExportCsv")}
                  </button>
                  <button
                    onClick={() => void handleExportLogs("json", true)}
                    disabled={logQuery.isLoading || exportingFormat !== null}
                    className={`px-4 py-2 text-sm rounded-lg font-medium border ${
                      isDark
                        ? "border-green-600 text-green-400 hover:bg-gray-700"
                        : "border-green-600 text-green-700 hover:bg-green-50"
                    } disabled:opacity-50`}
                  >
                    {exportingFormat === "json-raw"
                      ? t("logs.exporting")
                      : t("logs.exportRawJson")}
                  </button>

                  {/* P2（08-09）：检查点日志开关 */}
                  <div
                    className={`h-8 w-px ${isDark ? "bg-gray-600" : "bg-gray-300"}`}
                  />
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <span
                      className={`text-sm ${isDark ? "text-gray-300" : "text-gray-600"}`}
                    >
                      {t("settings.checkpointLogToggle")}
                    </span>
                    <div className="relative">
                      <input
                        type="checkbox"
                        className="sr-only peer"
                        checked={checkpointLogEnabled}
                        disabled={checkpointLogLoading}
                        onChange={async (e) => {
                          const enabled = e.target.checked;
                          setCheckpointLogEnabled(enabled);
                          setCheckpointLogLoading(true);
                          try {
                            await configService.set("checkpointLog", enabled);
                          } catch {
                            // 回退状态
                            setCheckpointLogEnabled(!enabled);
                          } finally {
                            setCheckpointLogLoading(false);
                          }
                        }}
                      />
                      <div
                        className={`w-10 h-5 rounded-full transition-colors ${
                          checkpointLogEnabled
                            ? "bg-blue-600"
                            : isDark
                              ? "bg-gray-600"
                              : "bg-gray-300"
                        } ${checkpointLogLoading ? "opacity-50" : ""}`}
                      />
                      <div
                        className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
                          checkpointLogEnabled ? "left-5" : "left-0.5"
                        }`}
                      />
                    </div>
                  </label>

                  <div
                    className={`h-8 w-px ${isDark ? "bg-gray-600" : "bg-gray-300"}`}
                  />
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 text-xs ${isDark ? "text-gray-300" : "text-gray-600"}`}
                      title={liveError ?? undefined}
                    >
                      <span
                        className={`w-2 h-2 rounded-full ${
                          liveStatus === "live"
                            ? "bg-green-500"
                            : liveStatus === "connecting"
                              ? "bg-yellow-400 animate-pulse"
                              : "bg-red-500"
                        }`}
                      />
                      {t(
                        liveStatus === "live"
                          ? "logs.liveConnected"
                          : liveStatus === "connecting"
                            ? "logs.liveConnecting"
                            : "logs.liveDisconnected",
                      )}
                    </span>
                    {pendingLogCount > 0 && (
                      <button
                        onClick={() => setLiveFollowing(true)}
                        className={`px-2 py-1 text-xs rounded-lg font-medium ${
                          isDark
                            ? "bg-blue-900/50 text-blue-300 hover:bg-blue-900"
                            : "bg-blue-50 text-blue-700 hover:bg-blue-100"
                        }`}
                      >
                        {t("logs.newLogs", { count: pendingLogCount })}
                      </button>
                    )}
                    <button
                      onClick={() => setLiveFollowing((value) => !value)}
                      className={`px-2 py-1 text-xs rounded-lg border ${
                        isDark
                          ? "border-gray-600 text-gray-300 hover:bg-gray-700"
                          : "border-gray-300 text-gray-600 hover:bg-gray-50"
                      }`}
                    >
                      {liveFollowing
                        ? t("logs.pauseLive")
                        : t("logs.resumeLive")}
                    </button>
                  </div>
                </div>
              </LogToolbar>

              <LogDiagnosticsPanel
                diagnostics={diagnostics}
                loading={diagnosticsLoading}
                error={diagnosticsError}
                isDark={isDark}
                cleaning={cleaningLogs}
                onRefresh={() => void loadDiagnostics()}
                onCleanup={() => void handleCleanupLogs()}
              />

              <LogViewer
                logs={logQuery.logs}
                isDark={isDark}
                onLoadMore={logQuery.loadMore}
                hasMore={logQuery.hasMore}
                isLoading={logQuery.isLoading}
                isLoadingMore={logQuery.isLoadingMore}
                error={logQuery.error}
                onRetry={logQuery.retry}
                searchQuery={searchQuery}
                onTraceClick={(traceId) => setTraceIdFilter(traceId)}
                selectedLogId={selectedLogId}
                onSelectLog={(log) => setSelectedLogId(log?.id ?? null)}
                onOpenTraceInOtel={openTraceInOtel}
                onOpenSession={(sessionId) => void openSessionInChat(sessionId)}
              />
            </>
          )}

          {activeTab === "frontend" && <FrontendLogsTab isDark={isDark} />}

          {activeTab === "sessions" && <SessionsTab isDark={isDark} />}

          {activeTab === "runlogs" && (
            <RunLogsTab isDark={isDark} appTimeZone={appTimeZone} />
          )}

          {/* 安全日志 */}
          {activeTab === "security" && (
            <div className="-mx-6 -mb-6">
              <SecurityDashboard />
            </div>
          )}

          {/* OTEL 追踪标签 */}
          {activeTab === "otel" && (
            <div className="max-w-3xl">
              {ENABLE_TRACE_REDESIGN ? (
                <OTELTraceViewer
                  traceIdFilter={traceIdFilter || undefined}
                  onClearTraceFilter={() => setTraceIdFilter("")}
                />
              ) : (
                <OTELSpanViewer />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default LogViewerPage;
