import {
  useEffect,
  useState,
  useCallback,
  useRef,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";
import SessionTitle from "../ChatArea/SessionTitle";
import { useConfigStore } from "../../stores/configStore";
import { monitorService } from "../../services/monitorService";
import { configService } from "../../services/configService";
import type { LogEntry, LogSource } from "../../types";
import type {
  SessionSummary,
  SessionDetail,
} from "../../services/monitorService";
import { logStore, type FrontendLogEntry } from "../../utils/logStore";
import SearchInput from "../common/SearchInput";
import LogViewer from "../common/LogViewer";
import { LogDialog } from "../common/LogDialog";
import { LogToolbar } from "../common/LogToolbar";
import { OTELSpanViewer } from "../common/OTELSpanViewer";
import { OTELTraceViewer } from "../common/OTELTraceViewer";
import SecurityDashboard from "./SecurityDashboard";
import { createLogger } from "@/utils/logger";
import { ENABLE_TRACE_REDESIGN } from "@/constants/ui";
import { useLogQuery } from "../../hooks/useLogQuery";
import { useToastStore } from "../../stores/toastStore";
import { useSessionStore } from "../../stores/sessionStore";
import { formatDateKeyInTimeZone } from "../../utils/format";
import { DEFAULT_TIMEZONE } from "../../constants/locale";

const logger = createLogger("components:logViewer");

const FRONTEND_LOGS_LIMIT = 50;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

type TabType =
  "logs" | "frontend" | "sessions" | "runlogs" | "security" | "otel";

function LogViewerPage() {
  const { t, i18n } = useTranslation();
  const config = useConfigStore((s) => s.config);
  const isDark = config.theme === "dark";
  const navigate = useNavigate();
  const addToast = useToastStore((s) => s.addToast);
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

  // 其余 Tab 筛选同样以 URL query 为单一事实源（刷新/前进后退/分享恢复）
  const frontendLevelFilter = searchParams.get("frontendLevel") || "all";
  const frontendModuleFilter = searchParams.get("frontendModule") || "";
  const frontendSearchQuery = searchParams.get("frontendQuery") || "";
  const sessionsSearchQuery = searchParams.get("sessionSearch") || "";
  const configuredTimeZone =
    typeof config.timezone === "string" ? config.timezone.trim() : "";
  const appTimeZone = configuredTimeZone || DEFAULT_TIMEZONE;
  const defaultRunLogDate = formatDateKeyInTimeZone(new Date(), appTimeZone);
  const runLogDate = searchParams.get("runDate") || defaultRunLogDate;
  const runLogSessionId = searchParams.get("runSession") || "";

  // 系统日志统一查询模型（请求序号/Abort/防抖/游标分页/三态）
  const [checkpointLogEnabled, setCheckpointLogEnabled] = useState(false);
  const [checkpointLogLoading, setCheckpointLogLoading] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);

  // 会话相关状态
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [isLoadingSessions, setIsLoadingSessions] = useState(false);
  const [isLoadingMoreSessions, setIsLoadingMoreSessions] = useState(false);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionsSearchInput, setSessionsSearchInput] =
    useState(sessionsSearchQuery);
  const [selectedSession, setSelectedSession] = useState<SessionDetail | null>(
    null,
  );
  const [expandedCallId, setExpandedCallId] = useState<string | null>(null);
  const sessionsSeqRef = useRef(0);
  const sessionDetailSeqRef = useRef(0);

  // 运行日志（run-logs）Tab（T2-5）
  const [runLogs, setRunLogs] = useState<Array<Record<string, unknown>>>([]);
  const [runLogsTotal, setRunLogsTotal] = useState(0);
  const [runLogsOffset, setRunLogsOffset] = useState(0);
  const [runLogsLoading, setRunLogsLoading] = useState(false);
  const [runLogsError, setRunLogsError] = useState<string | null>(null);
  const runLogsSeqRef = useRef(0);
  const runLogsLimit = 50;

  // 前端日志相关状态
  const [frontendLogs, setFrontendLogs] = useState<FrontendLogEntry[]>([]);
  const [frontendLogsTotal, setFrontendLogsTotal] = useState(0);
  const [frontendSearchInput, setFrontendSearchInput] =
    useState(frontendSearchQuery);
  const [frontendOffset, setFrontendOffset] = useState(0);
  // 最新值 ref：让 fetch 回调依赖稳定，避免 effect 与分页状态互相触发
  const frontendOffsetRef = useRef(0);
  frontendOffsetRef.current = frontendOffset;
  const sessionsLengthRef = useRef(0);
  sessionsLengthRef.current = sessions.length;
  const isLoadingMoreSessionsRef = useRef(false);
  isLoadingMoreSessionsRef.current = isLoadingMoreSessions;

  useEffect(() => {
    setSessionsSearchInput(sessionsSearchQuery);
  }, [sessionsSearchQuery]);
  useEffect(() => {
    setFrontendSearchInput(frontendSearchQuery);
  }, [frontendSearchQuery]);

  const logQuery = useLogQuery<
    LogEntry,
    { level: string; source: LogSource; search: string; traceId: string }
  >({
    enabled: activeTab === "logs",
    filters: {
      level: levelFilter,
      source: sourceFilter,
      search: searchQuery,
      traceId: traceIdFilter,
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
  const { isLoading: logsLoading, prependLiveLogs } = logQuery;
  const [diagnostics, setDiagnostics] = useState<Awaited<
    ReturnType<typeof monitorService.getLogDiagnostics>
  > | null>(null);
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
          t("logs.cleanupBytes", { size: formatBytes(result.bytesFreed) }),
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
        levelFilter !== "all" ? (levelFilter as LogEntry["level"]) : undefined;
      const source = sourceFilter !== "all" ? sourceFilter : undefined;
      const search = searchQuery || undefined;
      const traceId = traceIdFilter || undefined;
      monitorService
        .streamLogs(
          { level, source, search, traceId },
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
  }, [activeTab, levelFilter, sourceFilter, searchQuery, traceIdFilter]);

  useEffect(() => {
    if (logsLoading || !liveFollowing) return;
    if (pendingLogsRef.current.length === 0) return;
    const pending = pendingLogsRef.current;
    pendingLogsRef.current = [];
    setPendingLogCount(0);
    prependLiveLogs(pending);
  }, [logsLoading, liveFollowing, prependLiveLogs]);

  const fetchSessions = useCallback(
    async (reset = true) => {
      if (!reset && isLoadingMoreSessionsRef.current) return;
      const requestId = ++sessionsSeqRef.current;
      if (reset) {
        setIsLoadingSessions(true);
        setSessionsError(null);
      } else {
        setIsLoadingMoreSessions(true);
      }
      try {
        const offset = reset ? 0 : sessionsLengthRef.current;
        const result = await monitorService.getSessions({
          limit: 50,
          offset,
          search: sessionsSearchQuery.trim() || undefined,
        });
        if (requestId !== sessionsSeqRef.current) return;
        setSessions((prev) => {
          if (reset) return result.sessions;
          const seen = new Set(prev.map((item) => item.sessionId));
          return [
            ...prev,
            ...result.sessions.filter((item) => !seen.has(item.sessionId)),
          ];
        });
        setSessionsTotal(result.total);
      } catch (e) {
        if (requestId !== sessionsSeqRef.current) return;
        setSessionsError(
          e instanceof Error
            ? e.message
            : t("settings.logViewerErrorFetchSessions"),
        );
      } finally {
        if (requestId === sessionsSeqRef.current) {
          setIsLoadingSessions(false);
          setIsLoadingMoreSessions(false);
        }
      }
    },
    [sessionsSearchQuery, t],
  );

  const fetchSessionDetail = useCallback(
    async (sessionId: string) => {
      const requestId = ++sessionDetailSeqRef.current;
      setLoadingSessionId(sessionId);
      setSessionsError(null);
      try {
        const result = await monitorService.getSessionDetail(sessionId);
        if (requestId !== sessionDetailSeqRef.current) return;
        setSelectedSession(result);
        setExpandedCallId(null);
      } catch (e) {
        if (requestId !== sessionDetailSeqRef.current) return;
        const message =
          e instanceof Error ? e.message : t("logs.sessionDetailFailed");
        logger.error("获取会话详情失败", e);
        setSessionsError(message);
        addToast("error", t("logs.sessionDetailFailed"), message);
      } finally {
        if (requestId === sessionDetailSeqRef.current) {
          setLoadingSessionId(null);
        }
      }
    },
    [addToast, t],
  );

  const fetchRunLogs = useCallback(
    async (offset = 0) => {
      const seq = ++runLogsSeqRef.current;
      setRunLogsLoading(true);
      setRunLogsError(null);
      try {
        const result = await monitorService.getRunLogs({
          date: runLogDate,
          sessionId: runLogSessionId.trim() || undefined,
          limit: runLogsLimit,
          offset,
        });
        if (seq !== runLogsSeqRef.current) return;
        setRunLogs(result.entries);
        setRunLogsTotal(result.total);
        setRunLogsOffset(offset);
      } catch (err) {
        if (seq !== runLogsSeqRef.current) return;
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
    if (activeTab === "runlogs") void fetchRunLogs(0);
  }, [activeTab, fetchRunLogs]);

  const fetchFrontendLogs = useCallback(
    (resetOffset = false) => {
      const params = {
        level:
          frontendLevelFilter !== "all"
            ? (frontendLevelFilter as FrontendLogEntry["level"])
            : undefined,
        module: frontendModuleFilter || undefined,
        search: frontendSearchQuery || undefined,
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
    [frontendLevelFilter, frontendModuleFilter, frontendSearchQuery],
  );

  useEffect(() => {
    // P2（08-09）：加载检查点日志开关状态
    configService
      .get("checkpointLog")
      .then((val) => {
        setCheckpointLogEnabled(val === true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (activeTab === "sessions") {
      void fetchSessions(true);
    }
  }, [activeTab, fetchSessions]);

  useEffect(() => {
    if (activeTab === "frontend") {
      fetchFrontendLogs(true);
    }
  }, [activeTab, fetchFrontendLogs, frontendLogSnapshot]);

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

  const formatFrontendDate = (timestamp: number): string => {
    const date = new Date(timestamp);
    const locale = i18n.language === "en" ? "en-US" : "zh-CN";
    return date.toLocaleString(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  };

  const handleSearch = () => {
    logQuery.retry();
  };

  const handleViewSessionDetail = (sessionId: string) => {
    fetchSessionDetail(sessionId);
  };

  const handleCloseSessionDetail = () => {
    setSelectedSession(null);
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

  const formatCost = (cost: number): string => {
    return cost.toFixed(4);
  };

  const formatTokens = (tokens: number): string => {
    if (tokens >= 1000) {
      return (tokens / 1000).toFixed(1) + "K";
    }
    return tokens.toString();
  };

  const formatDate = (dateStr: string): string => {
    const date = new Date(dateStr);
    const locale = i18n.language === "en" ? "en-US" : "zh-CN";
    return date.toLocaleString(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const tabs = [
    { key: "logs" as TabType, label: t("settings.logViewerTabLogs") },
    { key: "frontend" as TabType, label: t("settings.logViewerTabFrontend") },
    { key: "sessions" as TabType, label: t("settings.logViewerTabSessions") },
    { key: "runlogs" as TabType, label: t("settings.logViewerTabRunLogs") },
    { key: "security" as TabType, label: t("settings.securityLog") },
    { key: "otel" as TabType, label: t("settings.logViewerTabOtel") },
  ];

  return (
    <div
      className={`flex-1 overflow-y-auto ${isDark ? "bg-gray-900" : "bg-gray-50"}`}
    >
      <div className="max-w-7xl mx-auto w-full p-6">
        {/* 标签页切换 */}
        <div className="flex gap-2 mb-6">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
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
                  <option value="all">{t("settings.logViewerLevelAll")}</option>
                  <option value="debug">Debug</option>
                  <option value="info">Info</option>
                  <option value="warn">Warning</option>
                  <option value="error">Error</option>
                </select>
                <select
                  value={sourceFilter}
                  onChange={(e) => setSourceFilter(e.target.value as LogSource)}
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
                    {liveFollowing ? t("logs.pauseLive") : t("logs.resumeLive")}
                  </button>
                </div>
              </div>
            </LogToolbar>

            {(diagnostics || diagnosticsLoading || diagnosticsError) && (
              <div
                className={`mb-4 p-3 rounded-lg border flex flex-wrap items-center gap-3 text-xs ${
                  isDark
                    ? "border-gray-700 bg-gray-800 text-gray-300"
                    : "border-gray-200 bg-white text-gray-600"
                }`}
              >
                <span className="font-medium">
                  {t("logs.diagnosticsTitle")}
                </span>
                {diagnosticsLoading && <span>{t("common.loading")}</span>}
                {diagnosticsError && (
                  <span className={isDark ? "text-red-400" : "text-red-600"}>
                    {diagnosticsError}
                  </span>
                )}
                {diagnostics && diagnostics.diagnostic ? (
                  <>
                    <span
                      className={
                        diagnostics.diagnostic.overall === "healthy"
                          ? "text-green-600 dark:text-green-400"
                          : diagnostics.diagnostic.overall === "degraded"
                            ? "text-yellow-600 dark:text-yellow-400"
                            : "text-red-600 dark:text-red-400"
                      }
                    >
                      {t(
                        diagnostics.diagnostic.overall === "healthy"
                          ? "logs.diagnosticsHealthy"
                          : diagnostics.diagnostic.overall === "degraded"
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
                        size: formatBytes(diagnostics.totalBytes ?? 0),
                      })}
                    </span>
                    <span>
                      {t("logs.diagnosticsErrors", {
                        count: diagnostics.diagnostic.stats?.errorCount ?? 0,
                      })}
                    </span>
                    <span>
                      {t("logs.diagnosticsRotated", {
                        count: diagnostics.rotatedCount ?? 0,
                        max: diagnostics.retention?.maxRotatedLogs ?? 0,
                      })}
                    </span>
                  </>
                ) : (
                  diagnostics && (
                    <span
                      className={isDark ? "text-yellow-400" : "text-yellow-600"}
                    >
                      {t("logs.diagnosticsUnavailable")}
                    </span>
                  )
                )}
                <button
                  onClick={() => void handleCleanupLogs()}
                  disabled={cleaningLogs || diagnosticsLoading}
                  className={`ml-auto px-2 py-1 rounded border disabled:opacity-50 ${isDark ? "border-red-700 text-red-300 hover:bg-gray-700" : "border-red-200 text-red-600 hover:bg-red-50"}`}
                >
                  {cleaningLogs
                    ? t("logs.cleanupRunning")
                    : t("logs.cleanupExpired")}
                </button>
                <button
                  onClick={() => void loadDiagnostics()}
                  disabled={diagnosticsLoading}
                  className={`px-2 py-1 rounded border disabled:opacity-50 ${isDark ? "border-gray-600 hover:bg-gray-700" : "border-gray-300 hover:bg-gray-50"}`}
                >
                  {t("security.auditRefresh")}
                </button>
              </div>
            )}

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

        {/* 前端日志标签 */}
        {activeTab === "frontend" && (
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
              </div>
              <div className="flex flex-wrap gap-4 mt-3 text-xs">
                <span className={isDark ? "text-gray-400" : "text-gray-500"}>
                  {t("logs.frontendTotal", { count: frontendLogsTotal })}
                </span>
                <span className="text-gray-400">|</span>
                <span className="text-gray-400">
                  Debug:{" "}
                  <span className="text-gray-300">
                    {logStore.countByLevel("debug")}
                  </span>
                </span>
                <span className="text-gray-400">
                  Info:{" "}
                  <span className="text-blue-400">
                    {logStore.countByLevel("info")}
                  </span>
                </span>
                <span className="text-gray-400">
                  Warn:{" "}
                  <span className="text-yellow-400">
                    {logStore.countByLevel("warn")}
                  </span>
                </span>
                <span className="text-gray-400">
                  Error:{" "}
                  <span className="text-red-400">
                    {logStore.countByLevel("error")}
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
        )}

        {/* LLM 会话标签 */}
        {activeTab === "sessions" && (
          <>
            <div
              className={`mb-4 rounded-lg border p-4 ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"} flex flex-wrap items-center gap-3`}
            >
              <div className="flex-1 min-w-[200px]">
                <SearchInput
                  value={sessionsSearchInput}
                  onChange={(value) => {
                    setSessionsSearchInput(value);
                    if (!value) setUrlParam("sessionSearch", null);
                  }}
                  onSearch={() =>
                    setUrlParam(
                      "sessionSearch",
                      sessionsSearchInput.trim() || null,
                    )
                  }
                  placeholder={t("logs.sessionSearchPlaceholder")}
                  isDark={isDark}
                />
              </div>
              <span
                className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
              >
                {t("logs.runLogsCount", { count: sessionsTotal })}
              </span>
            </div>

            {sessionsError && (
              <div
                className={`mb-4 p-3 rounded-lg text-sm ${isDark ? "bg-red-900/30 text-red-400 border border-red-800" : "bg-red-50 text-red-600 border border-red-200"}`}
              >
                {sessionsError}
              </div>
            )}

            {isLoadingSessions ? (
              <div className="flex justify-center items-center py-12">
                <div
                  className={`w-6 h-6 border-4 border-blue-600 border-t-transparent rounded-full animate-spin ${isDark ? "" : ""}`}
                ></div>
              </div>
            ) : sessions.length === 0 ? (
              <div
                className={`text-center py-12 ${isDark ? "text-gray-400" : "text-gray-500"}`}
              >
                <p>{t("settings.logViewerNoSessions")}</p>
              </div>
            ) : (
              <div
                className={`space-y-3 ${isDark ? "bg-gray-900" : "bg-white"} rounded-lg border ${isDark ? "border-gray-700" : "border-gray-200"} overflow-hidden`}
              >
                {sessions.map((session) => (
                  <div
                    key={session.sessionId}
                    className={`p-4 hover:bg-gray-100 cursor-pointer transition-colors ${isDark ? "hover:bg-gray-800" : ""} border-b ${isDark ? "border-gray-800" : "border-gray-100"} last:border-b-0`}
                    onClick={() => handleViewSessionDetail(session.sessionId)}
                  >
                    <div className="flex items-start justify-between">
                      <div className="flex-1">
                        <SessionTitle
                          text={session.title}
                          fallback={`${t("settings.logViewerSessionPrefix")} ${session.sessionId.substring(0, 8)}`}
                          as="h3"
                          truncate={false}
                          className={`font-medium ${isDark ? "text-gray-100" : "text-gray-900"}`}
                        />
                        <div className="flex flex-wrap gap-2 mt-2">
                          <span
                            className={`px-2 py-0.5 text-xs rounded ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"}`}
                          >
                            {session.models.join(", ")}
                          </span>
                          <span
                            className={`px-2 py-0.5 text-xs rounded ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"}`}
                          >
                            {session.totalRequests}{" "}
                            {t("settings.logViewerCallCount")}
                          </span>
                          <span
                            className={`px-2 py-0.5 text-xs rounded ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"}`}
                          >
                            {formatTokens(session.totalTokens)} tokens
                          </span>
                          <span
                            className={`px-2 py-0.5 text-xs rounded ${isDark ? "bg-green-900/50 text-green-400" : "bg-green-50 text-green-600"}`}
                          >
                            ${formatCost(session.totalCostUsd)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {loadingSessionId === session.sessionId && (
                          <span
                            className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
                          >
                            {t("common.loading")}
                          </span>
                        )}
                        <div
                          className={`text-sm ${isDark ? "text-gray-400" : "text-gray-500"}`}
                        >
                          {formatDate(session.lastCallAt)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                {sessions.length < sessionsTotal && (
                  <div
                    className={`p-3 border-t flex justify-center ${isDark ? "border-gray-800" : "border-gray-100"}`}
                  >
                    <button
                      onClick={() => void fetchSessions(false)}
                      disabled={isLoadingMoreSessions || isLoadingSessions}
                      className={`px-6 py-2 text-sm rounded-lg font-medium disabled:opacity-50 ${
                        isDark
                          ? "bg-gray-700 hover:bg-gray-600 text-gray-300"
                          : "bg-gray-100 hover:bg-gray-200 text-gray-700"
                      }`}
                    >
                      {isLoadingMoreSessions
                        ? t("common.loading")
                        : t("logs.loadMoreSessions")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* 运行日志（run-logs）Tab */}
        {activeTab === "runlogs" && (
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
                    onChange={(e) =>
                      setUrlParam("runDate", e.target.value || null)
                    }
                    className={`ml-2 px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200" : "bg-white border-gray-300 text-gray-700"}`}
                  />
                </label>
                <input
                  type="text"
                  value={runLogSessionId}
                  onChange={(e) =>
                    setUrlParam("runSession", e.target.value || null)
                  }
                  placeholder={t("logs.runLogsSessionPlaceholder")}
                  className={`flex-1 min-w-[180px] px-3 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200 placeholder-gray-500" : "bg-white border-gray-300 text-gray-700 placeholder-gray-400"}`}
                />
                <button
                  onClick={() => void fetchRunLogs(0)}
                  disabled={runLogsLoading}
                  className="px-4 py-2 text-sm rounded-lg font-medium bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
                >
                  {runLogsLoading
                    ? t("common.loading")
                    : t("security.auditRefresh")}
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
                {runLogs.map((entry, index) => (
                  <div
                    key={String(entry.runId ?? `${runLogDate}-${index}`)}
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
                      <span
                        className={isDark ? "text-gray-400" : "text-gray-500"}
                      >
                        {String(entry.startedAt ?? entry.ts ?? "")}
                      </span>
                      <span
                        className={isDark ? "text-gray-400" : "text-gray-500"}
                      >
                        {String(entry.reason ?? entry.status ?? "")}
                      </span>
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
                ))}
                <div className="flex items-center justify-end gap-2 pt-2 text-xs">
                  <button
                    disabled={runLogsOffset === 0 || runLogsLoading}
                    onClick={() =>
                      void fetchRunLogs(
                        Math.max(0, runLogsOffset - runLogsLimit),
                      )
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
                      runLogsOffset + runLogs.length >= runLogsTotal ||
                      runLogsLoading
                    }
                    onClick={() =>
                      void fetchRunLogs(runLogsOffset + runLogsLimit)
                    }
                    className={`px-3 py-1 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-100"}`}
                  >
                    {t("logs.runLogsNext")}
                  </button>
                </div>
              </div>
            )}
          </>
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

      {/* 会话详情弹窗 */}
      {selectedSession && (
        <LogDialog
          open
          onClose={handleCloseSessionDetail}
          title={
            selectedSession.title ||
            `${t("settings.logViewerSessionPrefix")} ${selectedSession.sessionId.substring(0, 8)}`
          }
          titleText={
            selectedSession.title ||
            `${t("settings.logViewerSessionPrefix")} ${selectedSession.sessionId.substring(0, 8)}`
          }
          isDark={isDark}
          maxWidthClass="max-w-4xl"
        >
          <div
            className={`p-4 border-b ${isDark ? "border-gray-700" : "border-gray-200"}`}
          >
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div>
                <div
                  className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                >
                  {t("settings.logViewerStatTotalCalls")}
                </div>
                <div
                  className={`text-lg font-medium ${isDark ? "text-gray-200" : "text-gray-800"}`}
                >
                  {selectedSession.totalRequests}
                </div>
              </div>
              <div>
                <div
                  className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                >
                  {t("settings.logViewerStatInputToken")}
                </div>
                <div
                  className={`text-lg font-medium ${isDark ? "text-blue-400" : "text-blue-600"}`}
                >
                  {formatTokens(selectedSession.totalInputTokens)}
                </div>
              </div>
              <div>
                <div
                  className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                >
                  {t("settings.logViewerStatOutputToken")}
                </div>
                <div
                  className={`text-lg font-medium ${isDark ? "text-green-400" : "text-green-600"}`}
                >
                  {formatTokens(selectedSession.totalOutputTokens)}
                </div>
              </div>
              <div>
                <div
                  className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                >
                  {t("settings.logViewerStatTotalCost")}
                </div>
                <div
                  className={`text-lg font-medium ${isDark ? "text-yellow-400" : "text-yellow-600"}`}
                >
                  ${formatCost(selectedSession.totalCostUsd)}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 mt-4">
              <span
                className={`px-2 py-1 text-xs rounded ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"}`}
              >
                {t("settings.logViewerLabelModel")}:{" "}
                {selectedSession.models.join(", ")}
              </span>
              <span
                className={`px-2 py-1 text-xs rounded ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"}`}
              >
                {t("settings.logViewerLabelProvider")}:{" "}
                {selectedSession.providers.join(", ")}
              </span>
            </div>
          </div>

          <div className="p-4">
            <h3
              className={`text-sm font-medium mb-3 ${isDark ? "text-gray-300" : "text-gray-700"}`}
            >
              {t("settings.logViewerLlmCalls")} ({selectedSession.calls.length})
            </h3>
            <div className="space-y-3">
              {selectedSession.calls.map((call, index) => (
                <div
                  key={call.requestId}
                  className={`p-3 rounded-lg ${isDark ? "bg-gray-700" : "bg-gray-50"}`}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`text-xs font-medium ${isDark ? "text-gray-400" : "text-gray-500"}`}
                        >
                          #{index + 1}
                        </span>
                        <span
                          className={`text-sm font-medium ${isDark ? "text-gray-200" : "text-gray-800"}`}
                        >
                          {call.model}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 text-xs rounded ${isDark ? "bg-gray-600 text-gray-300" : "bg-gray-200 text-gray-600"}`}
                        >
                          {call.provider}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-4 mt-2 text-xs">
                        <span
                          className={isDark ? "text-gray-400" : "text-gray-500"}
                        >
                          {t("settings.logViewerLabelInput")}:{" "}
                          <span
                            className={
                              isDark ? "text-blue-400" : "text-blue-600"
                            }
                          >
                            {call.inputTokens}
                          </span>
                        </span>
                        <span
                          className={isDark ? "text-gray-400" : "text-gray-500"}
                        >
                          {t("settings.logViewerLabelOutput")}:{" "}
                          <span
                            className={
                              isDark ? "text-green-400" : "text-green-600"
                            }
                          >
                            {call.outputTokens}
                          </span>
                        </span>
                        {call.cacheReadTokens > 0 && (
                          <span
                            className={
                              isDark ? "text-gray-400" : "text-gray-500"
                            }
                          >
                            {t("settings.logViewerLabelCacheRead")}:{" "}
                            <span
                              className={
                                isDark ? "text-cyan-400" : "text-cyan-600"
                              }
                            >
                              {call.cacheReadTokens}
                            </span>
                          </span>
                        )}
                        {call.cacheCreateTokens > 0 && (
                          <span
                            className={
                              isDark ? "text-gray-400" : "text-gray-500"
                            }
                          >
                            {t("settings.logViewerLabelCacheCreate")}:{" "}
                            <span
                              className={
                                isDark ? "text-purple-400" : "text-purple-600"
                              }
                            >
                              {call.cacheCreateTokens}
                            </span>
                          </span>
                        )}
                        <span
                          className={isDark ? "text-gray-400" : "text-gray-500"}
                        >
                          {t("settings.logViewerLabelDuration")}:{" "}
                          <span
                            className={
                              isDark ? "text-orange-400" : "text-orange-600"
                            }
                          >
                            {call.durationMs}ms
                          </span>
                        </span>
                        <span
                          className={isDark ? "text-gray-400" : "text-gray-500"}
                        >
                          {t("settings.logViewerLabelCost")}:{" "}
                          <span
                            className={
                              isDark ? "text-yellow-400" : "text-yellow-600"
                            }
                          >
                            ${formatCost(call.costUsd)}
                          </span>
                        </span>
                      </div>
                    </div>
                    <span
                      className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                    >
                      {formatDate(call.timestamp)}
                    </span>
                  </div>
                  {(call.request || call.response) && (
                    <div className="mt-2">
                      <button
                        onClick={() =>
                          setExpandedCallId(
                            expandedCallId === call.requestId
                              ? null
                              : call.requestId,
                          )
                        }
                        className={`text-xs underline ${isDark ? "text-blue-400" : "text-blue-600"}`}
                      >
                        {t("logs.callDetails")}
                      </button>
                      {expandedCallId === call.requestId && (
                        <pre
                          className={`mt-2 p-2 text-xs rounded overflow-auto max-h-64 ${isDark ? "bg-gray-900 text-gray-300" : "bg-gray-100 text-gray-700"}`}
                        >
                          {JSON.stringify(
                            {
                              request: call.request,
                              response: call.response,
                            },
                            null,
                            2,
                          )}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </LogDialog>
      )}
    </div>
  );
}

export default LogViewerPage;
