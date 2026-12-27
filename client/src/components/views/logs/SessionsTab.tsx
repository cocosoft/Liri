import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import SessionTitle from "../../ChatArea/SessionTitle";
import { monitorService } from "../../../services/monitorService";
import type {
  SessionDetail,
  SessionSummary,
} from "../../../services/monitorService";
import SearchInput from "../../common/SearchInput";
import { SessionDetailDialog } from "./SessionDetailDialog";
import { createLogger } from "@/utils/logger";
import { useToastStore } from "../../../stores/toastStore";
import { currentLocale } from "../../../utils/format";

const logger = createLogger("components:logViewer:sessions");

export function SessionsTab({ isDark }: { isDark: boolean }) {
  const { t } = useTranslation();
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

  const sessionsSearchQuery = searchParams.get("sessionSearch") || "";

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [isLoadingSessions, setIsLoadingSessions] = useState(false);
  const [isLoadingMoreSessions, setIsLoadingMoreSessions] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionsSearchInput, setSessionsSearchInput] =
    useState(sessionsSearchQuery);
  const [selectedSession, setSelectedSession] = useState<SessionDetail | null>(
    null,
  );
  const sessionsSeqRef = useRef(0);
  const sessionDetailSeqRef = useRef(0);
  const sessionsLengthRef = useRef(0);
  sessionsLengthRef.current = sessions.length;
  const isLoadingMoreSessionsRef = useRef(false);
  isLoadingMoreSessionsRef.current = isLoadingMoreSessions;

  useEffect(() => {
    setSessionsSearchInput(sessionsSearchQuery);
  }, [sessionsSearchQuery]);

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

  useEffect(() => {
    void fetchSessions(true);
  }, [fetchSessions]);

  const handleViewSessionDetail = (sessionId: string) => {
    fetchSessionDetail(sessionId);
  };

  const handleCloseSessionDetail = () => {
    setSelectedSession(null);
  };

  const handleExportSessions = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const search = sessionsSearchQuery.trim() || undefined;
      const result = await monitorService.getSessions({
        limit: 1000,
        offset: 0,
        search,
      });
      const payload = {
        exportedAt: new Date().toISOString(),
        filters: { search: search ?? null },
        total: result.total,
        truncated: result.total > result.sessions.length,
        sessions: result.sessions,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `llm-sessions-${Date.now()}.json`;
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
    } finally {
      setExporting(false);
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
    const locale = currentLocale();
    return date.toLocaleString(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  return (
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
              setUrlParam("sessionSearch", sessionsSearchInput.trim() || null)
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
        <button
          onClick={() => void fetchSessions(true)}
          disabled={isLoadingSessions || isLoadingMoreSessions}
          className="px-4 py-2 text-sm rounded-lg font-medium bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
        >
          {isLoadingSessions ? t("common.loading") : t("security.auditRefresh")}
        </button>
        <button
          onClick={() => void handleExportSessions()}
          disabled={exporting || isLoadingSessions}
          className="px-4 py-2 text-sm rounded-lg font-medium bg-green-600 hover:bg-green-700 text-white disabled:opacity-50"
        >
          {exporting ? t("logs.exporting") : t("settings.logViewerExportJson")}
        </button>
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
                      {session.totalRequests} {t("settings.logViewerCallCount")}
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

      {selectedSession && (
        <SessionDetailDialog
          session={selectedSession}
          isDark={isDark}
          onClose={handleCloseSessionDetail}
        />
      )}
    </>
  );
}
