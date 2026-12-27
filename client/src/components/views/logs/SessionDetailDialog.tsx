import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LogDialog } from "../../common/LogDialog";
import { currentLocale } from "../../../utils/format";
import { useCopyFeedback } from "../../../hooks/useCopyFeedback";
import type { SessionDetail } from "../../../services/monitorService";

function formatCost(cost: number): string {
  return cost.toFixed(4);
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    return (tokens / 1000).toFixed(1) + "K";
  }
  return tokens.toString();
}

function formatDate(dateStr: string): string {
  const date = new Date(dateStr);
  const locale = currentLocale();
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SessionDetailDialog({
  session: selectedSession,
  isDark,
  onClose,
}: {
  session: SessionDetail;
  isDark: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { feedback, copy } = useCopyFeedback();
  const [expandedCallId, setExpandedCallId] = useState<string | null>(null);

  return (
    <LogDialog
      open
      onClose={onClose}
      headerActions={
        <button
          type="button"
          onClick={() =>
            void copy("session", JSON.stringify(selectedSession, null, 2))
          }
          className={`px-2 py-1 text-xs rounded border ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
        >
          {feedback?.id === "session"
            ? feedback.ok
              ? t("logs.copied")
              : t("logs.copyFailed")
            : t("logs.copyJson")}
        </button>
      }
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
                        className={isDark ? "text-blue-400" : "text-blue-600"}
                      >
                        {call.inputTokens}
                      </span>
                    </span>
                    <span
                      className={isDark ? "text-gray-400" : "text-gray-500"}
                    >
                      {t("settings.logViewerLabelOutput")}:{" "}
                      <span
                        className={isDark ? "text-green-400" : "text-green-600"}
                      >
                        {call.outputTokens}
                      </span>
                    </span>
                    {call.cacheReadTokens > 0 && (
                      <span
                        className={isDark ? "text-gray-400" : "text-gray-500"}
                      >
                        {t("settings.logViewerLabelCacheRead")}:{" "}
                        <span
                          className={isDark ? "text-cyan-400" : "text-cyan-600"}
                        >
                          {call.cacheReadTokens}
                        </span>
                      </span>
                    )}
                    {call.cacheCreateTokens > 0 && (
                      <span
                        className={isDark ? "text-gray-400" : "text-gray-500"}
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
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void copy(
                        `call:${call.requestId}`,
                        JSON.stringify(call, null, 2),
                      )
                    }
                    className={`shrink-0 px-1.5 py-0.5 text-[10px] rounded border ${isDark ? "border-gray-600 text-gray-400 hover:bg-gray-700" : "border-gray-300 text-gray-500 hover:bg-gray-100"}`}
                  >
                    {feedback?.id === `call:${call.requestId}`
                      ? feedback.ok
                        ? t("logs.copied")
                        : t("logs.copyFailed")
                      : t("common.copy")}
                  </button>
                  <span
                    className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                  >
                    {formatDate(call.timestamp)}
                  </span>
                </div>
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
  );
}
