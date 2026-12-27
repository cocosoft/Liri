import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SpanList } from "./SpanList";
import { useCopyFeedback } from "../../../hooks/useCopyFeedback";
import type { SanitizedSpan, GroupedTrace } from "./utils";

interface TraceCardProps {
  trace: GroupedTrace;
  expanded: boolean;
  onToggle: () => void;
  searchQuery: string;
  viewMode: "tree" | "waterfall";
  isDark?: boolean;
  highlightedSpanId?: string;
  onSpanClick: (span: SanitizedSpan) => void;
}

export const TraceCard = memo(function TraceCard({
  trace,
  expanded,
  onToggle,
  searchQuery,
  viewMode,
  isDark,
  highlightedSpanId,
  onSpanClick,
}: TraceCardProps) {
  const { t } = useTranslation();
  const { feedback, copy } = useCopyFeedback();
  const colorDot = {
    ok: "🟢",
    warning: "🟡",
    error: "🔴",
    empty: "⚪",
  }[trace.status];

  const totalDuration = formatDuration(trace.totalDurationMs);
  const traceIdShort = trace.traceId.slice(0, 12);
  const orphanBadge = trace.hasOrphans ? t("otel.incompleteBadge") : "";

  const copyTraceId = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      void copy(trace.traceId, trace.traceId);
    },
    [copy, trace.traceId],
  );
  const traceCopyState =
    feedback?.id === trace.traceId ? (feedback.ok ? "copied" : "failed") : null;
  const traceCopyLabel =
    traceCopyState === "copied"
      ? t("logs.copied")
      : traceCopyState === "failed"
        ? t("logs.copyFailed")
        : t("otel.clickCopyTraceId");

  const bgCard = isDark
    ? "bg-gray-800 border-gray-700"
    : "bg-white border-gray-200";
  const textPrimary = isDark ? "text-gray-100" : "text-gray-900";
  const textSecondary = isDark ? "text-gray-400" : "text-gray-500";

  return (
    <div
      className={`rounded-lg border ${bgCard} mb-2 overflow-hidden transition-opacity ${
        expanded ? "" : "opacity-60"
      }`}
    >
      {/* Title bar */}
      <div
        className={`px-4 py-2.5 flex items-center gap-2 cursor-pointer select-none border-b ${
          isDark
            ? "border-gray-700 hover:bg-gray-700"
            : "border-gray-100 hover:bg-gray-50"
        }`}
        onClick={onToggle}
      >
        <span className="text-xs font-mono">{expanded ? "▾" : "▸"}</span>
        <span>{colorDot}</span>
        <button
          type="button"
          className={`text-sm font-mono ${textPrimary} cursor-pointer hover:underline bg-transparent border-0 p-0`}
          onClick={copyTraceId}
          aria-label={traceCopyLabel}
          title={traceCopyLabel}
        >
          {traceIdShort}
        </button>
        <span
          className={`text-xs px-1.5 py-0.5 rounded ${
            isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"
          }`}
        >
          {trace.moduleLabel}
        </span>
        <span className={`text-xs ${textSecondary}`}>
          {t("otel.spansCount", {
            count: trace.spans.length,
            duration: totalDuration,
          })}
        </span>
        {trace.errorCount > 0 && (
          <span className="text-xs px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-400 font-medium">
            ⚠ {trace.errorCount}
          </span>
        )}
        {orphanBadge && (
          <span className="text-xs text-gray-400" title={t("otel.orphanTitle")}>
            {orphanBadge}
          </span>
        )}
      </div>

      {/* Span list */}
      {expanded &&
        (trace.spans.length === 0 ? (
          <div className={`px-4 py-2 text-xs ${textSecondary}`}>
            {t("otel.evicted")}
          </div>
        ) : (
          <SpanList
            spans={trace.spans}
            viewMode={viewMode}
            isDark={isDark}
            highlightedSpanId={highlightedSpanId}
            searchQuery={searchQuery}
            onSpanClick={onSpanClick}
          />
        ))}
    </div>
  );
});

function formatDuration(ms: number): string {
  if (ms < 1) return "<1ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
