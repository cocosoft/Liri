/**
 * LogTab — 会话日志面板（Session Log）
 *
 * 右侧面板核心视图：展示 AI 思考过程 / 工具调用 / 系统事件的时间轴流。
 * - 详情默认全展开（日志心智：摊开看），长内容 200px 限高 + 「显示全部」
 * - 事件流虚拟滚动（@tanstack/react-virtual，复用现有依赖）
 * - 失败工具：整行浅红背景 + 结果不截断 + 重试
 * - streaming 稳定：事件 key 稳定，状态切换只更新该行不重排
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import { useChatStore } from "../../stores/chat";
import { useChatInspectorStore } from "../../stores/chatInspectorStore";
import { useModelSwitchStore } from "../../stores/modelSwitchStore";
import { getToolDisplayName } from "../../utils/toolHumanSummary";
import { getToolResultFull } from "../../stores/chat/chat-message.slice";
// 2026-11-24（批次 4 / B3）：工具结果态**单一派生**（与组头/工具卡/行内标签同源）
import { deriveToolOutcome } from "../../stores/chat/toolOutcome";
import { useSessionStore } from "../../stores/sessionStore";
import { toastError } from "../../stores/toastStore";
import { useTrajectoryStore } from "../../stores/chat/trajectoryStore";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import {
  buildLogEventsFromEvents,
  countRawToolErrorRecords,
  extractError,
  filterLogEventsByType,
  logEventMessageId,
  partitionOrphanLogEventsBeforeTurns,
  summarizeResult,
  type LogEvent,
} from "../../utils/sessionLog";
import { ClampedBody } from "../common/ClampedBody";
// P1-6（2026-09-22）：Turn 折叠状态与轨迹 Tab 共用同一实现（归一化）
import { useCollapsedTurns } from "../../hooks/useCollapsedTurns";
import {
  deriveTrajectoryLayout,
  type TrajectoryTurn,
} from "../../stores/chat/deriveTrajectoryLayout";

type LogView = "all" | "user" | "thinking" | "text" | "tool" | "system" | "failed";

/** P1-E：日志视图模式——分组（默认，按 Turn 归组）/ 平铺（现状逐条） */
type LogViewMode = "group" | "flat";

/** P1-D：分组视图拍平行（虚拟滚动行） */
type LogFlatRow =
  | { kind: "group-orphan-header"; key: string }
  | {
      kind: "turn-header";
      turn: TrajectoryTurn;
      key: string;
      counts: TurnCounts;
    }
  | { kind: "event"; event: LogEvent; key: string };

/** Turn 统计徽标数据 */
interface TurnCounts {
  user: number;
  thinking: number;
  text: number;
  tool: number;
  system: number;
  failed: number;
}

/** 按事件类型统计 Turn 内事件数（单一数据源：turn.steps → cells → event） */
function countTurnEvents(turn: TrajectoryTurn): TurnCounts {
  const counts: TurnCounts = {
    user: 0,
    thinking: 0,
    text: 0,
    tool: 0,
    system: 0,
    failed: 0,
  };
  for (const step of turn.steps) {
    for (const cell of step.cells) {
      const e = cell.event;
      switch (e.type) {
        case "user/message":
          counts.user++;
          break;
        case "assistant/thinking":
          counts.thinking++;
          break;
        case "assistant/text":
        case "assistant/text-batch":
          counts.text++;
          break;
        case "assistant/tool_call":
          counts.tool++;
          break;
        case "assistant/status":
          counts.system++;
          break;
        default:
          break;
      }
      if (
        e.type === "tool/result" &&
        (e.data as { isError?: boolean }).isError
      ) {
        counts.failed++;
      }
    }
  }
  return counts;
}

// ─── 工具函数 ─────────────────────────────────────

function formatTime(ts: number): string {
  if (!ts) return "--:--";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

// ─── 子组件：单条事件 ─────────────────────────────

/** 2026-12-28 Issue #1658：日志行定位到主对话消息（复用 highlightedRoundId 滚动/高亮链路） */
function LocateMessageButton({ event }: { event: LogEvent }) {
  const { t } = useTranslation();
  const messageId = logEventMessageId(event);
  if (!messageId) return null;
  return (
    <button
      type="button"
      data-testid={`log-locate-${event.key}`}
      onClick={(e) => {
        e.stopPropagation();
        // 2026-12-28 Issue #1785：目标消息不在当前已加载页时 toast 提示，避免静默无效
        const loaded = useChatStore.getState().messages as Array<{
          id?: unknown;
        }>;
        if (!loaded.some((m) => m.id === messageId)) {
          toastError(new Error(t("chatInspector.locateMessageNotLoaded")));
          return;
        }
        useChatInspectorStore.getState().setHighlightedRoundId(messageId);
      }}
      className="px-1.5 py-0.5 rounded text-[10px] text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors shrink-0"
      title={t("chatInspector.locateMessage")}
    >
      {t("chatInspector.locateMessage")}
    </button>
  );
}

function ToolRowImpl({
  event,
  isStreaming,
}: {
  event: LogEvent;
  isStreaming: boolean;
}) {
  const { t } = useTranslation();
  const { feedback: copyFeedback, copy } = useCopyFeedback();
  const record = event.record!;
  const displayName = getToolDisplayName(record.name);
  const hasArgs = record.arguments && Object.keys(record.arguments).length > 0;
  const hasResult = record.result !== undefined && record.result !== null;
  // 全链路修复①（2026-08-23）：提问工具（ask_user_question）无 result 是"等待回答"
  // 语义（协议契约，非执行中）——不显示"进行中"，避免误导为挂起的运行任务
  const isWaitingAnswer =
    record.name === "ask_user_question" && record.status === "running";
  // G7（2026-11-03）：本卡合并了多条原始 `tool/result` ⇒ 卡片自述条数（与横幅的"原始错误数"互补）
  const rawResultCount = record.rawResultCount ?? 0;
  // 2026-11-24（批次 4 / B3）：与组头/工具卡同一派生（待审批 / 执行中 / 完成 / 失败 / 中断）。
  // 原实现自带两套补充判据（`pendingApproval` 单独分支 + `running && !isStreaming` 中断），
  // 与工具卡/组头结论不一致。`isStreaming` 如实传入：流已结束仍 running ⇒ 中断。
  const outcome = isWaitingAnswer
    ? "running"
    : deriveToolOutcome(record, { isStreaming });
  const isFailed = outcome === "failed";
  const isPendingApproval = outcome === "pending_approval";
  const isInterrupted = outcome === "interrupted";
  const isNotSuccess = outcome === "not_success";
  const errorText = extractError(record);
  const icon =
    outcome === "pending_approval"
      ? "⏳"
      : isWaitingAnswer
        ? "🗣"
        : outcome === "interrupted"
          ? "⏸"
          : outcome === "running"
            ? "🔄"
            : outcome === "failed"
              ? "❌"
              : isNotSuccess
                ? "⚠️"
                : outcome === "unknown"
                  ? "❔"
                  : "✅";

  const handleCopy = useCallback(() => {
    let text: string;
    if (record._hasFullResult) {
      const full = getToolResultFull(record.id);
      text = typeof full === "string" ? full : JSON.stringify(full, null, 2);
    } else {
      text =
        typeof record.result === "string"
          ? record.result
          : JSON.stringify(record.result, null, 2);
    }
    void copy(record.id, text);
  }, [copy, record]);

  return (
    <div
      className={`py-1.5 px-3 ${
        isFailed ? "bg-red-50 dark:bg-red-950/30" : ""
      }`}
    >
      <div className="flex items-center gap-1.5 text-xs">
        <span className="text-gray-400 dark:text-gray-500 font-mono text-[10px] shrink-0">
          {formatTime(event.time)}
        </span>
        <span className="shrink-0">{icon}</span>
        <span className="font-medium text-gray-700 dark:text-gray-300 break-all">
          {displayName}
        </span>
        {rawResultCount > 1 && (
          <span className="text-gray-500 dark:text-gray-400 shrink-0 text-[10px]">
            {t("chatInspector.cardRawCount", { count: rawResultCount })}
          </span>
        )}
        {isPendingApproval && (
          <span className="ml-auto text-amber-500 shrink-0 text-[10px]">
            {t("chat.pendingApproval")}
          </span>
        )}
        {outcome === "running" && !isWaitingAnswer && !isPendingApproval && (
          <span className="ml-auto text-blue-500 animate-pulse shrink-0 text-[10px]">
            {t("chatInspector.statusRunning")}
          </span>
        )}
        {isWaitingAnswer && (
          <span className="ml-auto text-amber-500 shrink-0 text-[10px]">
            {t("chatInspector.waitingAnswer")}
          </span>
        )}
        {isInterrupted && (
          <span className="ml-auto text-gray-500 shrink-0 text-[10px]">
            {t("chatInspector.interrupted")}
          </span>
        )}
      </div>
      {event.title && (
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
          {event.title}
        </p>
      )}
      {hasArgs && (
        <ClampedBody
          label={t("chatInspector.argsLabel")}
          text={JSON.stringify(record.arguments, null, 2)}
        />
      )}
      {isPendingApproval && (
        <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
          {t("chatInspector.pendingApprovalHint")}
        </p>
      )}
      {outcome === "completed" && hasResult && (
        <ClampedBody
          label={t("chatInspector.resultLabel")}
          text={summarizeResult(record.result)}
          noClamp={isFailed}
        />
      )}
      {outcome === "completed" && !hasResult && (
        <p className="text-gray-400 dark:text-gray-500 text-xs mt-1">
          {t("chatInspector.toolCompletedNoResult")}
        </p>
      )}
      {errorText && (
        <div className="mt-1 text-red-500 dark:text-red-400 text-xs whitespace-pre-wrap break-all">
          {errorText}
        </div>
      )}
      <div className="flex gap-1 mt-1">
        <LocateMessageButton event={event} />
        {outcome === "completed" && hasResult && (
          <button
            onClick={handleCopy}
            className="px-1.5 py-0.5 rounded text-[10px] text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
            title={t("chatInspector.copyResult")}
          >
            {copyFeedback?.id === record.id
              ? copyFeedback.ok
                ? t("logs.copied")
                : t("logs.copyFailed")
              : t("common.copy")}
          </button>
        )}
      </div>
    </div>
  );
}
const ToolRow = React.memo(ToolRowImpl);

function LogRowImpl({
  event,
  isStreaming,
  expanded,
  onToggleExpanded,
}: {
  event: LogEvent;
  isStreaming: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { t } = useTranslation();
  const isSystem = event.kind === "system";
  // P1-C（2026-08-26）：thinking/text 默认折叠为标题行，点击展开全文；
  // text（AI 回复）用 💬 图标 + 加粗标题作语义锚点（P0-B）
  const isCollapsible = event.kind === "thinking" || event.kind === "text";
  if (event.kind === "tool" && event.record) {
    return <ToolRow event={event} isStreaming={isStreaming} />;
  }
  const icon =
    event.kind === "user"
      ? "👤"
      : event.kind === "text"
        ? "💬"
        : isSystem
          ? "⚠️"
          : "💭";
  return (
    <div className="py-1.5 px-3">
      <div className="w-full flex items-start gap-1.5 text-xs">
        <button
          type="button"
          onClick={isCollapsible ? onToggleExpanded : undefined}
          className={`flex-1 min-w-0 text-left flex items-start gap-1.5 text-xs ${
            isCollapsible
              ? "cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/40 rounded px-1 -mx-1"
              : ""
          }`}
        >
          <span className="text-gray-400 dark:text-gray-500 font-mono text-[10px] mt-0.5 shrink-0">
            {formatTime(event.time)}
          </span>
          <span className="shrink-0">{icon}</span>
          <span
            className={`break-all ${
              event.kind === "text"
                ? "font-semibold text-gray-800 dark:text-gray-200"
                : "font-medium text-gray-700 dark:text-gray-300"
            }`}
          >
            {event.title}
          </span>
          {isCollapsible && (
            <span className="ml-auto text-gray-400 dark:text-gray-500 shrink-0 text-[10px] mt-0.5">
              {expanded
                ? t("chatInspector.collapse")
                : t("chatInspector.expand")}
            </span>
          )}
        </button>
        <LocateMessageButton event={event} />
      </div>
      {event.content && expanded && <ClampedBody text={event.content} />}
    </div>
  );
}
const LogRow = React.memo(LogRowImpl);

// P1-D：Turn 分组头（统计徽标 + 完成/中断状态 + 一键折叠整个 turn）
function TurnHeaderRow({
  row,
  collapsed,
  onToggle,
}: {
  row: Extract<LogFlatRow, { kind: "turn-header" }>;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const { turn, counts } = row;
  return (
    <div className="px-3 py-1.5 bg-gray-50/80 dark:bg-gray-900/80 border-b border-gray-100 dark:border-gray-800">
      <button
        type="button"
        onClick={onToggle}
        className="w-full flex items-center gap-2 text-[11px] text-left"
      >
        <span className="font-semibold text-blue-600 dark:text-blue-400 shrink-0">
          Turn {turn.turn}
        </span>
        <span className="text-gray-400 shrink-0 font-mono">
          seq {turn.startSeq}-{turn.endSeq}
        </span>
        {counts.thinking > 0 && (
          <span className="text-gray-500 dark:text-gray-400 shrink-0">
            💭 {counts.thinking}
          </span>
        )}
        {counts.text > 0 && (
          <span className="text-gray-500 dark:text-gray-400 shrink-0">
            💬 {counts.text}
          </span>
        )}
        {counts.user > 0 && (
          <span className="text-gray-500 dark:text-gray-400 shrink-0">
            👤 {counts.user}
          </span>
        )}
        {counts.tool > 0 && (
          <span className="text-gray-500 dark:text-gray-400 shrink-0">
            🛠 {counts.tool}
          </span>
        )}
        {counts.system > 0 && (
          <span className="text-gray-400 dark:text-gray-500 shrink-0">
            ⚠️ {counts.system}
          </span>
        )}
        {counts.failed > 0 && (
          <span className="text-red-500 shrink-0">❌ {counts.failed}</span>
        )}
        {turn.completed ? (
          <span className="text-green-600 dark:text-green-400 shrink-0">
            {t("chatInspector.completed")}
          </span>
        ) : turn.interrupted ? (
          <span className="text-orange-500 shrink-0">
            {t("chatInspector.interrupted")}
          </span>
        ) : (
          <span className="text-amber-500 shrink-0">
            {t("chatInspector.statusRunning")}
          </span>
        )}
        <span className="ml-auto text-gray-400 dark:text-gray-500 shrink-0">
          {collapsed
            ? t("trajectory.turn.expand")
            : t("trajectory.turn.collapse")}
        </span>
      </button>
    </div>
  );
}
const TurnHeader = React.memo(TurnHeaderRow);

// ─── 主组件 ───────────────────────────────────────

function LogTab() {
  const { t } = useTranslation();
  const isStreaming = useChatStore((s) => s.isStreaming);
  const setActiveToolCount = useChatInspectorStore((s) => s.setActiveToolCount);
  const currentModelName = useModelSwitchStore((s) => s.currentModelName);
  // R-3（2026-08-23）：LogTab 改从事件流构建日志（事件 seq 精确序 + 流式实时），
  // 不再从 messages 投影重建（buildLogEvents）——与轨迹 Tab 共用 trajectoryStore 事件源
  const currentSessionId = useSessionStore((s) => s.currentSession?.id);
  const trajEvents = useTrajectoryStore((s) => s.events);
  const trajLoading = useTrajectoryStore((s) => s.loading);
  const trajError = useTrajectoryStore((s) => s.error);
  const loadEvents = useTrajectoryStore((s) => s.loadEvents);

  useEffect(() => {
    if (currentSessionId) void loadEvents(currentSessionId);
  }, [currentSessionId, loadEvents]);

  const events = useMemo(
    () => buildLogEventsFromEvents(trajEvents),
    [trajEvents],
  );

  // P1-D：Turn 布局（复用 deriveTrajectoryLayout，CS01 归一化）
  const layout = useMemo(
    () => deriveTrajectoryLayout(trajEvents),
    [trajEvents],
  );

  const [view, setView] = useState<LogView>("all");
  const [typeFilter, setTypeFilter] = useState("");
  // 展开态提升到列表层，避免虚拟行滚出 overscan 卸载后丢失
  const [expandedLogKeys, setExpandedLogKeys] = useState<Set<string>>(
    new Set(),
  );
  const toggleLogExpanded = useCallback((key: string) => {
    setExpandedLogKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  // P1-E：视图模式（分组默认 / 平铺兜底）
  const [viewMode, setViewMode] = useState<LogViewMode>("group");
  // P1-D：折叠的 Turn 集合（按 turn 序号），turn 头可一键折叠整个 turn
  // P1-6（2026-09-22）：状态机制改为与轨迹 Tab **共用同一 hook**（归一化；原为本地 Set 实现，
  // 与 `ChatInspector` 的折叠逻辑重复）
  const { collapsedTurns, toggleTurn } = useCollapsedTurns();

  // 过滤判定（平铺与分组共用，避免两份 switch 漂移）
  const passFilter = useCallback(
    (e: LogEvent) => {
      if (typeFilter.trim() && filterLogEventsByType([e], typeFilter).length === 0) {
        return false;
      }
      switch (view) {
        case "user":
          return e.kind === "user";
        case "thinking":
          return e.kind === "thinking";
        case "text":
          return e.kind === "text";
        case "tool":
          return e.kind === "tool";
        case "system":
          return e.kind === "system";
        case "failed":
          return e.status === "failed";
        default:
          return true;
      }
    },
    [view, typeFilter],
  );

  const filtered = useMemo(
    () => events.filter(passFilter),
    [events, passFilter],
  );

  // P1-D：分组视图拍平行——Turn 头（含统计徽标）+ turn 内事件卡片。
  // 合并器按 turn 内事件子序列运行（buildLogEventsFromEvents），避免跨 turn 错误合并
  const groupedRows = useMemo(() => {
    const rows: LogFlatRow[] = [];
    const orphanLogs = buildLogEventsFromEvents(layout.orphanEvents).filter(
      passFilter,
    );
    // Issue #1710：turn/start 之前的 user/message 等 orphan 日志按 seq 归入后续 turn，
    // 不再统一堆到顶部；剩余 trailing 归未分组区。
    const { leadingByTurn, trailing } =
      partitionOrphanLogEventsBeforeTurns(orphanLogs, layout.turns);
    layout.turns.forEach((turn, turnIndex) => {
      const leadingLogs = leadingByTurn[turnIndex] ?? [];
      const counts = countTurnEvents(turn);
      for (const l of leadingLogs) {
        if (l.kind === "user") counts.user++;
      }
      rows.push({
        kind: "turn-header",
        turn,
        key: `turn-${turn.startSeq}`,
        counts,
      });
      if (collapsedTurns.has(turn.turn)) return;
      for (const l of leadingLogs) {
        rows.push({ kind: "event", event: l, key: l.key });
      }
      const turnEvents = turn.steps.flatMap((s) => s.cells.map((c) => c.event));
      const turnLogs = buildLogEventsFromEvents(turnEvents).filter(passFilter);
      for (const l of turnLogs)
        rows.push({ kind: "event", event: l, key: l.key });
    });
    if (trailing.length > 0) {
      rows.push({ kind: "group-orphan-header", key: "orphan-header" });
      for (const l of trailing)
        rows.push({ kind: "event", event: l, key: l.key });
    }
    return rows;
  }, [layout, passFilter, collapsedTurns]);

  // 当前视图的行（group → 分组行；flat → 过滤后逐条）
  const rows = useMemo((): LogFlatRow[] => {
    if (viewMode === "group") return groupedRows;
    return filtered.map((e) => ({ kind: "event", event: e, key: e.key }));
  }, [viewMode, groupedRows, filtered]);

  // 收起态角标：进行中工具数（历史回放无"进行中"——无 result 的工具已归为"已中断"）
  const runningCount = useMemo(
    () =>
      isStreaming ? events.filter((e) => e.status === "running").length : 0,
    [events, isStreaming],
  );
  useEffect(() => {
    setActiveToolCount(runningCount);
  }, [runningCount, setActiveToolCount]);

  // 状态概览计数：仅统计工具事件（思考/系统事件无进行中/完成/失败语义）
  const completedCount = useMemo(
    () =>
      events.filter((e) => e.kind === "tool" && e.status === "completed")
        .length,
    [events],
  );

  const countOf = useCallback(
    (kind: LogView) =>
      kind === "failed"
        ? events.filter((e) => e.status === "failed").length
        : kind === "all"
          ? events.length
          : events.filter((e) => e.kind === kind).length,
    [events],
  );

  // 模型切换合成事件（前端监听，不等后端）
  const prevModelRef = useRef<string | null>(null);
  const [lastModelSwitch, setLastModelSwitch] = useState<{
    time: number;
    from: string;
    to: string;
  } | null>(null);
  useEffect(() => {
    const prev = prevModelRef.current;
    if (prev !== null && currentModelName && currentModelName !== prev) {
      setLastModelSwitch({
        time: Date.now(),
        from: prev,
        to: currentModelName,
      });
    }
    if (currentModelName) prevModelRef.current = currentModelName;
  }, [currentModelName]);

  // 虚拟滚动（行 = 分组视图拍平行 或 平铺过滤行）
  const parentRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 120,
    overscan: 8,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  const FILTERS: { id: LogView; labelKey: string }[] = [
    { id: "all", labelKey: "chatInspector.filterAll" },
    { id: "user", labelKey: "chatInspector.filterUser" },
    { id: "text", labelKey: "chatInspector.filterReply" },
    { id: "tool", labelKey: "chatInspector.filterTool" },
    { id: "thinking", labelKey: "chatInspector.filterThinking" },
    { id: "system", labelKey: "chatInspector.filterSystem" },
  ];
  const failedCount = countOf("failed");
  // P0（2026-11-03，cwd 方案 §六.2）：failed 是「合并卡片数」——同一 toolCallId 的
  // 多条 tool/result 错误被合并成一张卡。这里数原始错误记录数，两者并列展示，
  // 消除「面板 17 卡 vs 导出 36 条」的口径困惑（仅当两者不一致时附加显示）。
  const rawErrorCount = useMemo(
    () => countRawToolErrorRecords(trajEvents),
    [trajEvents],
  );

  return (
    <div className="flex flex-col h-full">
      {/* 面板说明 */}
      <div className="px-3 pt-3 pb-2 shrink-0">
        <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-200">
          {t("chatInspector.sessionLog")}
        </h3>
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 leading-relaxed">
          {t("chatInspector.sessionLogDesc")}
        </p>
      </div>

      {/* 状态概览 + 失败告警条 */}
      <div className="px-3 pb-1 shrink-0">
        <div className="flex items-center gap-3 text-xs text-gray-500 dark:text-gray-400">
          <span className="flex items-center gap-1">
            <span className="inline-block w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
            {t("chatInspector.runningCount", { count: runningCount })}
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block w-2 h-2 rounded-full bg-green-500" />
            {t("chatInspector.completedCount", { count: completedCount })}
          </span>
        </div>
        {failedCount > 0 && (
          <button
            onClick={() => setView(view === "failed" ? "all" : "failed")}
            className={`mt-1.5 w-full flex items-center gap-1.5 px-2 py-1 rounded text-xs text-red-600 dark:text-red-400 border transition-colors ${
              view === "failed"
                ? "bg-red-100 dark:bg-red-900/40 border-red-300 dark:border-red-700"
                : "bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800 hover:bg-red-100 dark:hover:bg-red-900/40"
            }`}
          >
            <span>✗</span>
            <span>
              {t("chatInspector.failedTools", { count: failedCount })}
              {rawErrorCount > failedCount &&
                t("chatInspector.failedRawCount", { count: rawErrorCount })}
            </span>
          </button>
        )}
      </div>

      {/* 过滤标签 + 视图切换 */}
      <div className="px-3 py-1.5 flex items-center gap-1 shrink-0">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            onClick={() => setView(f.id)}
            className={`px-2 py-0.5 rounded text-[11px] transition-colors ${
              view === f.id
                ? "bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-300"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
            }`}
          >
            {t(f.labelKey)} {countOf(f.id)}
          </button>
        ))}
        <input
          data-testid="log-type-filter"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          placeholder={t("chatInspector.typeFilterPlaceholder")}
          aria-label={t("chatInspector.typeFilterPlaceholder")}
          className="w-28 px-1.5 py-0.5 rounded text-[11px] border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200"
        />
        <span className="flex-1" />
        {/* P1-E：视图切换（分组默认 / 平铺兜底） */}
        <button
          onClick={() => setViewMode(viewMode === "group" ? "flat" : "group")}
          className="px-2 py-0.5 rounded text-[11px] text-gray-400 dark:text-gray-500 border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors shrink-0"
          title={t("chatInspector.viewToggleTitle")}
        >
          {viewMode === "group"
            ? t("chatInspector.flatView")
            : t("chatInspector.groupView")}
        </button>
      </div>

      {/* 模型切换合成事件 */}
      {lastModelSwitch && (
        <div className="mx-3 mb-1 px-2 py-1 rounded text-[11px] bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 shrink-0">
          {t("chatInspector.modelSwitched", {
            from: lastModelSwitch.from,
            to: lastModelSwitch.to,
          })}
        </div>
      )}

      {/* 事件流（虚拟滚动） */}
      <div ref={parentRef} className="flex-1 min-h-0 overflow-y-auto">
        {rows.length === 0 ? (
          <div className="px-3 py-8 text-center text-sm text-gray-500 dark:text-gray-400">
            {events.length === 0 ? (
              trajLoading ? (
                <p className="text-xs mt-1">{t("chatInspector.loadingLog")}</p>
              ) : trajError ? (
                <p className="text-xs mt-1">
                  {t("chatInspector.loadFailed", { error: trajError })}
                </p>
              ) : (
                <>
                  <p>{t("chatInspector.noLog")}</p>
                  <p className="text-xs mt-1">
                    {isStreaming
                      ? t("chatInspector.aiGenerating")
                      : t("chatInspector.aiRealtimeHint")}
                  </p>
                </>
              )
            ) : (
              <p>{t("chatInspector.noFilteredEvents")}</p>
            )}
          </div>
        ) : (
          <div
            style={{
              height: rowVirtualizer.getTotalSize(),
              position: "relative",
              width: "100%",
            }}
          >
            {rowVirtualizer.getVirtualItems().map((vi) => {
              const row = rows[vi.index];
              if (!row) return null;
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  {row.kind === "turn-header" ? (
                    <TurnHeader
                      row={row}
                      collapsed={collapsedTurns.has(row.turn.turn)}
                      onToggle={() => toggleTurn(row.turn.turn)}
                    />
                  ) : row.kind === "group-orphan-header" ? (
                    <div className="px-3 py-1 bg-gray-100/60 dark:bg-gray-800/40 border-b border-gray-100 dark:border-gray-800 text-[11px] text-gray-400 dark:text-gray-500">
                      {t("chatInspector.ungroupedEvents")}
                    </div>
                  ) : (
                    <LogRow
                      event={row.event}
                      isStreaming={isStreaming}
                      expanded={
                        row.event.kind === "thinking" ||
                        row.event.kind === "text"
                          ? expandedLogKeys.has(row.event.key)
                          : true
                      }
                      onToggleExpanded={() => toggleLogExpanded(row.event.key)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default React.memo(LogTab);
