import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { LogEntry } from "../../types";
import { extractInternalSource } from "./logSourceUtils";
import { currentLocale } from "../../utils/format";
import { copyTextWithFallback } from "../../utils/clipboard";
import { LogDialog } from "./LogDialog";

type CopyFeedback = { id: string; ok: boolean };

function useCopyFeedback() {
  const [feedback, setFeedback] = useState<CopyFeedback | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = useCallback(async (id: string, text: string) => {
    const ok = await copyTextWithFallback(text);
    setFeedback({ id, ok });
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setFeedback(null), 1500);
  }, []);

  return { feedback, copy };
}

function parseLogDetails(details: unknown): Record<string, unknown> | null {
  if (!details) return null;
  if (typeof details === "object" && !Array.isArray(details)) {
    return details as Record<string, unknown>;
  }
  if (typeof details !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(details);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // @ignore-catch: details 非 JSON 文本时不做上下文提取
    return null;
  }
}

function formatDetailsForDisplay(details: unknown): string {
  if (details === undefined || details === null) return "";
  if (typeof details !== "string") {
    try {
      return JSON.stringify(details, null, 2);
    } catch {
      // @ignore-catch: 无法序列化的 details 回退字符串展示
      return String(details);
    }
  }
  const trimmed = details.trim();
  if (trimmed && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      const parsed: unknown = JSON.parse(details);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(parsed, null, 2);
      }
    } catch {
      // @ignore-catch: details 非合法 JSON 时保留原始文本
    }
  }
  return details;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function firstScalar(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
  }
  return undefined;
}

function highlightText(text: string, query?: string): ReactNode {
  const q = query?.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const queryLower = q.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let idx = lower.indexOf(queryLower, cursor);
  let key = 0;
  while (idx !== -1) {
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push(
      <mark
        key={`mark-${key++}`}
        className="rounded bg-yellow-200 px-0.5 text-gray-900 dark:bg-yellow-700/70 dark:text-gray-100"
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    cursor = idx + q.length;
    idx = lower.indexOf(queryLower, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.length > 0 ? parts : text;
}

interface LogViewerProps {
  logs: LogEntry[];
  isDark?: boolean;
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoading?: boolean;
  isLoadingMore?: boolean;
  error?: string | null;
  onRetry?: () => void;
  searchQuery?: string;
  onTraceClick?: (traceId: string) => void;
  /** 受控详情选择（URL `logId` 深链）；缺省使用组件内部状态 */
  selectedLogId?: string | null;
  onSelectLog?: (log: LogEntry | null) => void;
  onOpenTraceInOtel?: (traceId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

interface LogDetailModalProps {
  log: LogEntry;
  isDark: boolean;
  onClose: () => void;
  onTraceClick?: (traceId: string) => void;
  onOpenTraceInOtel?: (traceId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

function LogDetailModal({
  log,
  isDark,
  onClose,
  onTraceClick,
  onOpenTraceInOtel,
  onOpenSession,
}: LogDetailModalProps) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const internalSource = extractInternalSource(log);
  const { feedback, copy } = useCopyFeedback();
  const formattedDetails = formatDetailsForDisplay(log.details);
  const detailsObj = parseLogDetails(log.details);
  const nestedContext =
    detailsObj?.context &&
    typeof detailsObj.context === "object" &&
    !Array.isArray(detailsObj.context)
      ? (detailsObj.context as Record<string, unknown>)
      : undefined;
  const linkedSessionId = firstString(
    detailsObj?.sessionId,
    detailsObj?.session_id,
    nestedContext?.sessionId,
    nestedContext?.session_id,
  );
  const linkedTurn = firstScalar(
    detailsObj?.turn,
    detailsObj?.turnIndex,
    detailsObj?.turn_index,
    nestedContext?.turn,
    nestedContext?.turnIndex,
  );
  const linkedToolName = firstString(
    detailsObj?.toolName,
    detailsObj?.tool_name,
    nestedContext?.toolName,
  );
  const linkedToolCallId = firstString(
    detailsObj?.toolCallId,
    detailsObj?.tool_call_id,
    nestedContext?.toolCallId,
  );

  const formatTime = (timestamp: number) => {
    return new Date(timestamp).toLocaleString(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  };

  return (
    <LogDialog
      open
      onClose={onClose}
      title={t("settings.logViewerDetailTitle")}
      titleText={t("settings.logViewerDetailTitle")}
      isDark={isDark}
      headerActions={
        <>
          {formattedDetails && (
            <button
              onClick={async () => {
                await copy("details", formattedDetails);
              }}
              className={`px-2 py-1 text-xs rounded border ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
            >
              {feedback?.id === "details"
                ? feedback.ok
                  ? t("logs.copied")
                  : t("logs.copyFailed")
                : t("logs.copyDetails")}
            </button>
          )}
          <button
            onClick={async () => {
              await copy("detail", JSON.stringify(log, null, 2));
            }}
            className={`px-2 py-1 text-xs rounded border ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
          >
            {feedback?.id === "detail"
              ? feedback.ok
                ? t("logs.copied")
                : t("logs.copyFailed")
              : t("logs.copyJson")}
          </button>
        </>
      }
    >
      <div className={`p-4 ${isDark ? "text-gray-300" : "text-gray-700"}`}>
        <div className="space-y-4">
          <div>
            <label
              className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("settings.logViewerFieldLevel")}
            </label>
            <span
              className={`px-2 py-1 rounded text-sm ${
                log.level === "error"
                  ? "bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-400"
                  : log.level === "warn"
                    ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/50 dark:text-yellow-400"
                    : log.level === "info"
                      ? "bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-400"
                      : "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300"
              }`}
            >
              {log.level.toUpperCase()}
            </span>
          </div>
          <div>
            <label
              className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("settings.logViewerFieldTime")}
            </label>
            <p className="text-sm">{formatTime(log.timestamp)}</p>
          </div>
          <div>
            <label
              className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("settings.logViewerFieldSource")}
            </label>
            <p className="text-sm">{log.source || "-"}</p>
          </div>
          <div>
            <label
              className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("settings.logViewerFieldModule")}
            </label>
            <p className="text-sm">{log.module || "-"}</p>
          </div>
          <div>
            <label
              className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("settings.logViewerFieldMessage")}
            </label>
            <p className="text-sm whitespace-pre-wrap">{log.message}</p>
            {internalSource && (
              <div className="mt-2">
                <InternalSourceBadge source={internalSource} isDark={isDark} />
              </div>
            )}
          </div>
          {log.details && (
            <div>
              <label
                className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
              >
                {t("settings.logViewerFieldDetails")}
              </label>
              <pre
                className={`p-3 rounded text-sm overflow-auto max-h-64 ${isDark ? "bg-gray-900 text-gray-300" : "bg-gray-100 text-gray-700"}`}
              >
                {formattedDetails}
              </pre>
            </div>
          )}
          {(linkedSessionId ||
            linkedTurn ||
            linkedToolName ||
            linkedToolCallId) && (
            <div>
              <label
                className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
              >
                {t("logs.linkedContext")}
              </label>
              <div
                className={`space-y-1 text-xs font-mono ${isDark ? "text-gray-300" : "text-gray-600"}`}
              >
                {linkedSessionId && (
                  <p>
                    <span
                      className={isDark ? "text-gray-500" : "text-gray-400"}
                    >
                      sessionId:{" "}
                    </span>
                    <span
                      className={isDark ? "text-blue-400" : "text-blue-600"}
                    >
                      {linkedSessionId}
                    </span>
                    {onOpenSession && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenSession(linkedSessionId);
                          onClose();
                        }}
                        className={`ml-2 underline ${isDark ? "text-blue-400" : "text-blue-600"}`}
                      >
                        {t("logs.openSession")}
                      </button>
                    )}
                  </p>
                )}
                {linkedTurn !== undefined && (
                  <p>
                    <span
                      className={isDark ? "text-gray-500" : "text-gray-400"}
                    >
                      turn:{" "}
                    </span>
                    {linkedTurn}
                  </p>
                )}
                {linkedToolName && (
                  <p>
                    <span
                      className={isDark ? "text-gray-500" : "text-gray-400"}
                    >
                      tool:{" "}
                    </span>
                    {linkedToolName}
                  </p>
                )}
                {linkedToolCallId && (
                  <p>
                    <span
                      className={isDark ? "text-gray-500" : "text-gray-400"}
                    >
                      toolCallId:{" "}
                    </span>
                    {linkedToolCallId}
                  </p>
                )}
              </div>
            </div>
          )}
          {(log.traceId || log.spanId) && (
            <div>
              <label
                className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-400" : "text-gray-500"}`}
              >
                Trace
              </label>
              {log.traceId && (
                <p className="text-xs font-mono">
                  <span className={isDark ? "text-gray-500" : "text-gray-400"}>
                    traceId:{" "}
                  </span>
                  <span className={isDark ? "text-blue-400" : "text-blue-600"}>
                    {log.traceId}
                  </span>
                  {onTraceClick && (
                    <button
                      type="button"
                      onClick={() => {
                        onTraceClick(log.traceId!);
                        onClose();
                      }}
                      className={`ml-2 underline ${isDark ? "text-blue-400" : "text-blue-600"}`}
                    >
                      {t("logs.filterByTrace")}
                    </button>
                  )}
                  {onOpenTraceInOtel && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenTraceInOtel(log.traceId!);
                        onClose();
                      }}
                      className={`ml-2 underline ${isDark ? "text-purple-400" : "text-purple-600"}`}
                    >
                      {t("logs.openTraceInOtel")}
                    </button>
                  )}
                </p>
              )}
              {log.spanId && (
                <p className="text-xs font-mono">
                  <span className={isDark ? "text-gray-500" : "text-gray-400"}>
                    spanId:{" "}
                  </span>
                  <span
                    className={isDark ? "text-purple-400" : "text-purple-600"}
                  >
                    {log.spanId}
                  </span>
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </LogDialog>
  );
}

const LEVEL_STYLES = {
  debug: {
    bg: "bg-gray-100 dark:bg-gray-800",
    text: "text-gray-500 dark:text-gray-400",
    label: "DEBUG",
  },
  info: {
    bg: "bg-blue-50 dark:bg-blue-900/20",
    text: "text-blue-600 dark:text-blue-400",
    label: "INFO",
  },
  warn: {
    bg: "bg-yellow-50 dark:bg-yellow-900/20",
    text: "text-yellow-600 dark:text-yellow-400",
    label: "WARN",
  },
  error: {
    bg: "bg-red-50 dark:bg-red-900/20",
    text: "text-red-600 dark:text-red-400",
    label: "ERROR",
  },
};

/** 未知/新增级别（如 fatal/trace）安全兜底：保留原级别标签，避免解引用 undefined 崩溃 */
function levelStyleOf(level: string): {
  bg: string;
  text: string;
  label: string;
} {
  const known = LEVEL_STYLES[level as keyof typeof LEVEL_STYLES];
  if (known) return known;
  return {
    bg: LEVEL_STYLES.info.bg,
    text: LEVEL_STYLES.info.text,
    label: (level || "info").toUpperCase(),
  };
}

/** 内部调用来源 → 徽章颜色（快速区分不同调用来源） */
const INTERNAL_SOURCE_COLORS: Record<string, string> = {
  executeStepPrompt:
    "bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300",
  queryEngine:
    "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300",
  fileSendToAI:
    "bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300",
  unknown: "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300",
};

/** 内部调用来源徽章（来源未知或缺失时用灰色兜底） */
function InternalSourceBadge({
  source,
  isDark,
}: {
  source: string;
  isDark: boolean;
}) {
  const color =
    INTERNAL_SOURCE_COLORS[source] ??
    (isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600");
  return (
    <span
      className={`shrink-0 px-1.5 py-0.5 rounded text-xs font-mono font-medium ${color}`}
      title={source}
    >
      {source}
    </span>
  );
}

function LogViewer({
  logs,
  isDark = false,
  onLoadMore,
  hasMore = false,
  isLoading = false,
  isLoadingMore = false,
  error = null,
  onRetry,
  searchQuery = "",
  onTraceClick,
  selectedLogId,
  onSelectLog,
  onOpenTraceInOtel,
  onOpenSession,
}: LogViewerProps) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const [internalSelectedLog, setInternalSelectedLog] =
    useState<LogEntry | null>(null);
  const selectedLog = useMemo(
    () =>
      selectedLogId !== undefined
        ? (logs.find((log) => log.id === selectedLogId) ?? null)
        : internalSelectedLog,
    [selectedLogId, logs, internalSelectedLog],
  );
  const selectLog = (log: LogEntry | null) => {
    if (onSelectLog) onSelectLog(log);
    else setInternalSelectedLog(log);
  };
  const { feedback: copyFeedback, copy } = useCopyFeedback();
  const [activeMatchPos, setActiveMatchPos] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const matchingIndexes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const result: number[] = [];
    logs.forEach((log, index) => {
      const haystack =
        `${log.message} ${log.module ?? ""} ${log.details ?? ""}`.toLowerCase();
      if (haystack.includes(q)) result.push(index);
    });
    return result;
  }, [logs, searchQuery]);

  const rowVirtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 56,
    measureElement: (element) => element.getBoundingClientRect().height,
    overscan: 8,
    getItemKey: (index) => logs[index]?.id ?? index,
  });

  useEffect(() => {
    setActiveMatchPos(0);
  }, [searchQuery, logs.length, matchingIndexes.length]);

  const goToMatch = (delta: number) => {
    if (matchingIndexes.length === 0) return;
    const next =
      (activeMatchPos + delta + matchingIndexes.length) %
      matchingIndexes.length;
    setActiveMatchPos(next);
    rowVirtualizer.scrollToIndex(matchingIndexes[next], { align: "center" });
  };

  const formatTime = (timestamp: number) => {
    return new Date(timestamp).toLocaleString(locale, {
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
        className={`rounded-lg border ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"}`}
      >
        {error && logs.length > 0 && (
          <div
            className={`p-3 border-b flex items-center justify-between gap-3 text-sm ${isDark ? "border-red-800 bg-red-900/30 text-red-400" : "border-red-200 bg-red-50 text-red-600"}`}
          >
            <span className="min-w-0 break-all">{error}</span>
            {onRetry && (
              <button
                onClick={onRetry}
                className={`shrink-0 px-2 py-1 rounded text-xs ${isDark ? "bg-gray-700 text-gray-200 hover:bg-gray-600" : "bg-white text-gray-700 border border-gray-200 hover:bg-gray-50"}`}
              >
                {t("common.retry")}
              </button>
            )}
          </div>
        )}
        {searchQuery.trim() && (
          <div
            className={`flex items-center justify-between gap-2 px-3 py-2 border-b text-xs ${isDark ? "border-gray-700 text-gray-400" : "border-gray-200 text-gray-500"}`}
          >
            <span>
              {t("logs.matchCount", { count: matchingIndexes.length })}
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => goToMatch(-1)}
                disabled={matchingIndexes.length === 0}
                className={`px-1.5 py-0.5 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 hover:bg-gray-700" : "border-gray-300 hover:bg-gray-50"}`}
              >
                {t("logs.prevMatch")}
              </button>
              <span className="tabular-nums min-w-[32px] text-center">
                {matchingIndexes.length > 0
                  ? `${activeMatchPos + 1}/${matchingIndexes.length}`
                  : "0"}
              </span>
              <button
                onClick={() => goToMatch(1)}
                disabled={matchingIndexes.length === 0}
                className={`px-1.5 py-0.5 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 hover:bg-gray-700" : "border-gray-300 hover:bg-gray-50"}`}
              >
                {t("logs.nextMatch")}
              </button>
            </div>
          </div>
        )}
        <div
          ref={scrollRef}
          className="overflow-y-auto"
          style={{ maxHeight: "60vh" }}
        >
          {isLoading && logs.length === 0 ? (
            <div
              className={`p-8 text-center ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("common.loading")}
            </div>
          ) : error && logs.length === 0 ? (
            <div
              className={`p-8 text-center space-y-3 ${isDark ? "text-red-400" : "text-red-600"}`}
            >
              <p className="text-sm break-all">{error}</p>
              {onRetry && (
                <button
                  onClick={onRetry}
                  className={`px-3 py-1.5 text-sm rounded-lg border ${isDark ? "border-gray-600 text-gray-200 hover:bg-gray-700" : "border-gray-300 text-gray-700 hover:bg-gray-50"}`}
                >
                  {t("common.retry")}
                </button>
              )}
            </div>
          ) : logs.length === 0 ? (
            <div
              className={`p-8 text-center ${isDark ? "text-gray-500" : "text-gray-400"}`}
            >
              {t("settings.logViewerNoLogs")}
            </div>
          ) : (
            <div
              style={{
                height: `${rowVirtualizer.getTotalSize()}px`,
                width: "100%",
                position: "relative",
              }}
            >
              {rowVirtualizer.getVirtualItems().map((virtualItem) => {
                const log = logs[virtualItem.index];
                if (!log) return null;
                const style = levelStyleOf(log.level);
                const internalSource = extractInternalSource(log);
                const isActiveMatch =
                  Boolean(searchQuery.trim()) &&
                  matchingIndexes[activeMatchPos] === virtualItem.index;
                return (
                  <div
                    key={virtualItem.key}
                    ref={rowVirtualizer.measureElement}
                    data-index={virtualItem.index}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${virtualItem.start}px)`,
                    }}
                  >
                    <div
                      className={`p-3 flex items-start gap-3 border-b cursor-pointer transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 ${isDark ? "border-gray-700" : "border-gray-100"} ${
                        isActiveMatch
                          ? isDark
                            ? "ring-1 ring-yellow-400"
                            : "ring-1 ring-yellow-500"
                          : ""
                      }`}
                      onClick={() => selectLog(log)}
                    >
                      <span
                        className={`shrink-0 w-8 text-right text-[10px] font-mono ${isDark ? "text-gray-500" : "text-gray-400"}`}
                      >
                        #{virtualItem.index + 1}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-xs font-mono font-medium shrink-0 ${style.bg} ${style.text}`}
                      >
                        {style.label}
                      </span>
                      <span
                        className={`shrink-0 text-xs font-mono ${isDark ? "text-gray-500" : "text-gray-400"}`}
                      >
                        {formatTime(log.timestamp)}
                      </span>
                      {internalSource ? (
                        <InternalSourceBadge
                          source={internalSource}
                          isDark={isDark}
                        />
                      ) : (
                        log.source && (
                          <span
                            className={`shrink-0 text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                          >
                            [{log.source}]
                          </span>
                        )
                      )}
                      <span
                        className={`flex-1 min-w-0 text-sm ${isDark ? "text-gray-300" : "text-gray-700"} truncate`}
                        title={log.message}
                      >
                        {highlightText(log.message, searchQuery)}
                      </span>
                      {log.traceId &&
                        (onTraceClick ? (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onTraceClick(log.traceId!);
                            }}
                            className="shrink-0 text-xs font-mono text-blue-500 hover:underline truncate max-w-[120px]"
                            title={log.traceId}
                          >
                            {log.traceId.slice(0, 8)}
                          </button>
                        ) : (
                          <span
                            className="shrink-0 text-xs font-mono text-blue-400 truncate max-w-[120px]"
                            title={log.traceId}
                          >
                            {log.traceId.slice(0, 8)}
                          </span>
                        ))}
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          await copy(log.id, JSON.stringify(log, null, 2));
                        }}
                        className={`shrink-0 px-1.5 py-0.5 text-[10px] rounded border ${isDark ? "border-gray-600 text-gray-400 hover:bg-gray-700" : "border-gray-300 text-gray-500 hover:bg-gray-100"}`}
                      >
                        {copyFeedback?.id === log.id
                          ? copyFeedback.ok
                            ? t("logs.copied")
                            : t("logs.copyFailed")
                          : t("common.copy")}
                      </button>
                      <span
                        className={`shrink-0 text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                      >
                        {t("settings.logViewerViewDetail")}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {hasMore && onLoadMore && (
          <div
            className={`p-3 border-t ${isDark ? "border-gray-700" : "border-gray-200"}`}
          >
            <button
              onClick={onLoadMore}
              disabled={isLoading || isLoadingMore}
              className={`w-full py-2 text-sm rounded-lg border disabled:opacity-50 disabled:cursor-not-allowed ${isDark ? "border-gray-600 text-gray-400 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
            >
              {isLoadingMore
                ? t("common.loading")
                : t("settings.logViewerLoadMore")}
            </button>
          </div>
        )}
      </div>
      {selectedLog && (
        <LogDetailModal
          log={selectedLog}
          isDark={isDark}
          onClose={() => selectLog(null)}
          onTraceClick={onTraceClick}
          onOpenTraceInOtel={onOpenTraceInOtel}
          onOpenSession={onOpenSession}
        />
      )}
    </>
  );
}

export default LogViewer;
