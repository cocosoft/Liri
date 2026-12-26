import { memo, useEffect, useRef } from "react";
import { TraceCard } from "./TraceCard";
import type { GroupedTrace, SanitizedSpan } from "./utils";

interface TraceListProps {
  traces: GroupedTrace[];
  expandedSet: Set<string>;
  onToggleExpand: (traceId: string) => void;
  searchQuery: string;
  viewMode: "tree" | "waterfall";
  isDark?: boolean;
  highlightedSpanId?: string;
  onSpanClick: (span: SanitizedSpan) => void;
}

const MAX_AUTO_EXPAND = 3;

export const TraceList = memo(function TraceList({
  traces,
  expandedSet,
  onToggleExpand,
  searchQuery,
  viewMode,
  isDark,
  highlightedSpanId,
  onSpanClick,
}: TraceListProps) {
  const initializedRef = useRef(false);

  // 首次拿到 Trace 时把前 N 条写入 expandedSet（之后完全由集合状态控制，
  // 用户可正常收起默认展开项，也不会因为点击任意一条而把其余默认项收起）。
  useEffect(() => {
    if (traces.length === 0) {
      initializedRef.current = false;
      return;
    }
    if (!initializedRef.current) {
      initializedRef.current = true;
      if (expandedSet.size === 0) {
        for (const trace of traces.slice(0, MAX_AUTO_EXPAND)) {
          onToggleExpand(trace.traceId);
        }
      }
    }
  }, [traces, expandedSet.size, onToggleExpand]);

  return (
    <div className="space-y-0">
      {traces.map((trace) => {
        const expanded = expandedSet.has(trace.traceId);

        return (
          <TraceCard
            key={trace.traceId}
            trace={trace}
            expanded={expanded}
            onToggle={() => onToggleExpand(trace.traceId)}
            searchQuery={searchQuery}
            viewMode={viewMode}
            isDark={isDark}
            highlightedSpanId={highlightedSpanId}
            onSpanClick={onSpanClick}
          />
        );
      })}
    </div>
  );
});
