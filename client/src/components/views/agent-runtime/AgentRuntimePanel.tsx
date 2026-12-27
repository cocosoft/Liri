/**
 * Agent 运行态面板（T8）—— 自 `CouncilAgentRolesPage` 抽离。
 *
 * **为什么抽离**：该页在 T8 加入本面板后由 **624 行增至 906 行**，突破
 * `lint:size` 的 **800 行阈值（阻塞合并，R04-001）**。本面板与角色 CRUD
 * **零耦合** —— 只读 `/v1/agents/control` + `/v1/agents/runs` 两个端点、
 * 无写操作、无 i18n 调用（原实现即硬编码中文），是天然的分割线。
 *
 * **数据源互补**：`control` 回答"此刻谁在跑"（内存活跃投影）；
 * `runs` 回答"刚跑完的结果与来源"（磁盘台账，含 O19 落盘的 `descriptorSource`）。
 */

import { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { httpLegacy as http } from "../../../services/httpClient";

type Translate = (key: string, options?: Record<string, unknown>) => string;

interface ActiveAgentItem {
  id: string;
  name: string;
  type: string;
  roleAgentId?: string;
  status: string;
  startTime: number;
}

interface AgentControlInfo {
  spawn: { paused: boolean; reason?: string | null; changedAt?: number | null };
  agents: ActiveAgentItem[];
}

interface AgentRunItem {
  toolCallId: string;
  agentId: string;
  name: string;
  agentType: string;
  status: string;
  /** 描述符来源（O19 落盘）：role-store / registry / builtin / default；未指定类型时为空 */
  descriptorSource: string | null;
  batchId: string | null;
  taskKey: string | null;
  startedAt: number | null;
  endedAt: number | null;
  error: string | null;
  /**
   * 失败归因（接线期③ ③-A 落盘）：**仅未完成 run** 且有可归因对象时存在。
   * 前端只消费 `failedNodeId` 与 `candidates`（`graph` 快照是审计用，不在面板渲染）。
   */
  attribution: AgentRunAttribution | null;
}

/** 归因载荷（与后端 `AgentRunAttribution` 的只读子集对齐） */
interface AgentRunAttribution {
  /** 归因起点（图中节点 id，如 `step:tu_1` / `run:...`） */
  failedNodeId: string;
  /** 根因候选（按因果强度降序） */
  candidates: Array<{
    nodeId: string;
    kind: string;
    distance: number;
    score: number;
    pathEvidenceRefs: string[];
  }>;
}

/** 来源 → i18n 键（与解析链的四级回退同源） */
const DESCRIPTOR_SOURCE_LABEL_KEYS: Record<string, string> = {
  "role-store": "agent.runtime.sourceRoleStore",
  registry: "agent.runtime.sourceRegistry",
  builtin: "agent.runtime.sourceBuiltin",
  default: "agent.runtime.sourceDefault",
};

/** 来源 → 展示文案（未识别的来源原样回显） */
function descriptorSourceLabel(source: string | null, t: Translate): string {
  if (!source) return "—";
  const key = DESCRIPTOR_SOURCE_LABEL_KEYS[source];
  return key ? t(key) : source;
}

/** 运行状态 → 图标（`unknown` = 陈旧自愈：无法证明结果，故用问号） */
function statusIcon(status: string): string {
  switch (status) {
    case "running":
      return "🔄";
    case "cancel_requested":
      return "🕓";
    case "completed":
      return "✅";
    case "unknown":
      return "❔";
    case "failed":
      return "❌";
    default:
      return "•";
  }
}

/** 时间戳 → 本地时间（缺省显示占位符） */
function formatTime(ts: number | null): string {
  return ts ? new Date(ts).toLocaleTimeString() : "—";
}

/**
 * 归因行文案（接线期③ ③-A）：候选按因果强度降序列出 `nodeId(score)`。
 *
 * 无候选 ⇒ 显式写"无上游候选"（失败点没有已声明的上游），**不编造**结论（CS06）。
 */
function formatAttribution(
  attribution: AgentRunAttribution,
  t: Translate,
): string {
  const list =
    attribution.candidates.length === 0
      ? t("agent.runtime.attributionNoCandidate")
      : attribution.candidates
          .map((c) => `${c.nodeId}(${c.score.toFixed(2)})`)
          .join(" → ");
  return t("agent.runtime.attributionLine", {
    node: attribution.failedNodeId,
    list,
  });
}

/** 归因行悬浮明细：逐候选给出距离与证据引用，便于独立复核 */
function attributionTooltip(
  attribution: AgentRunAttribution,
  t: Translate,
): string {
  if (attribution.candidates.length === 0) {
    return t("agent.runtime.tooltipNoUpstream");
  }
  return attribution.candidates
    .map((c) =>
      t("agent.runtime.tooltipCandidate", {
        node: c.nodeId,
        kind: c.kind,
        distance: c.distance,
        evidence: c.pathEvidenceRefs.join("、") || "—",
      }),
    )
    .join("\n");
}

interface AgentRuntimePanelProps {
  /** 主题（由父组件传入，避免在本组件重复订阅 configStore） */
  isDark: boolean;
}

export function AgentRuntimePanel({ isDark }: AgentRuntimePanelProps) {
  const { t } = useTranslation();
  const [control, setControl] = useState<AgentControlInfo | null>(null);
  const [runs, setRuns] = useState<AgentRunItem[]>([]);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState(false);
  const spawnActionInFlightRef = useRef(false);
  /** 请求序号：仅最新一轮响应可落 state（防并发/轮询乱序覆盖，issue #337） */
  const requestSeqRef = useRef(0);
  const manualLoadsRef = useRef(0);

  /**
   * 加载运行态（活跃投影）+ 最近运行台账（含"来源"列）。
   *
   * 两个数据源互补：`control` 回答"此刻谁在跑"（内存），`runs` 回答"刚跑完的结果与来源"（磁盘）。
   * `silent=true` 用于后台自动轮询：不置 loading（避免刷新按钮周期禁用/闪烁）。
   */
  const loadRuntime = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    const seq = ++requestSeqRef.current;
    if (!silent) {
      manualLoadsRef.current += 1;
      setRuntimeLoading(true);
    }
    try {
      const [controlResult, runsResult] = await Promise.allSettled([
        http.get<AgentControlInfo>("/v1/agents/control"),
        http.get<{ total: number; runs: AgentRunItem[] }>(
          "/v1/agents/runs?limit=20",
        ),
      ]);
      if (seq !== requestSeqRef.current) return;
      if (controlResult.status === "fulfilled") {
        setControl(controlResult.value);
      }
      if (runsResult.status === "fulfilled") {
        setRuns(runsResult.value?.runs ?? []);
      }
      setLoadError(
        controlResult.status === "rejected" || runsResult.status === "rejected",
      );
      // 新一轮加载已完成，旧操作失败提示随之失效（issue #716）
      setActionError(false);
    } catch {
      if (seq === requestSeqRef.current) setLoadError(true);
    } finally {
      if (!silent) {
        manualLoadsRef.current = Math.max(0, manualLoadsRef.current - 1);
        if (manualLoadsRef.current === 0) setRuntimeLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadRuntime();
  }, [loadRuntime]);

  /** 暂停/恢复新 spawn（issue #616）：成功后以响应 spawn 状态为准；同步 ref 锁防双击（#652） */
  const toggleSpawnPaused = async () => {
    if (spawnActionInFlightRef.current) return;
    spawnActionInFlightRef.current = true;
    const paused = control?.spawn.paused === true;
    setActionLoading(true);
    setActionError(false);
    try {
      const response = paused
        ? await http.post<{ spawn: AgentControlInfo["spawn"] }>(
            "/v1/agents/resume",
          )
        : await http.post<{ spawn: AgentControlInfo["spawn"] }>(
            "/v1/agents/pause",
            { reason: t("agent.runtime.pauseReason") },
          );
      // 作废操作完成前发起的在途加载，避免旧 spawn 快照覆盖本次操作结果（issue #985）
      requestSeqRef.current += 1;
      setControl((prev) =>
        prev
          ? {
              ...prev,
              spawn: response?.spawn ?? { ...prev.spawn, paused: !paused },
            }
          : prev,
      );
    } catch {
      setActionError(true);
    } finally {
      spawnActionInFlightRef.current = false;
      setActionLoading(false);
    }
  };

  /**
   * N-70（2026-09-25）：面板打开期间**自动刷新**运行态。
   *
   * 后端已把 `subagent_status`（子代理心跳，由 `SubAgentEventPump` 发布）接入编排 SSE 流；
   * 本面板用**轮询**消费（复用既有 HTTP 拉取 — 不为此新建前端 SSE 客户端，因为该通道
   * 此前在前端整体未被消费，单独接一条连接成本高于收益）。有活跃子代理时 5s 一次，
   * 无活跃时 15s（省请求）。
   */
  useEffect(() => {
    const hasActive = (control?.agents?.length ?? 0) > 0;
    const intervalMs = hasActive ? 5000 : 15000;
    const timer = setInterval(() => {
      void loadRuntime({ silent: true });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [loadRuntime, control?.agents?.length]);

  return (
    <div className="mt-6">
      <div className="flex items-center justify-between mb-2">
        <h3
          className={`text-sm font-semibold ${isDark ? "text-gray-300" : "text-gray-700"}`}
        >
          {t("agent.runtime.title")}
          {control?.spawn.paused ? t("agent.runtime.pausedSuffix") : ""}
        </h3>
        <div className="flex items-center gap-2">
          {control && (
            <button
              onClick={() => void toggleSpawnPaused()}
              disabled={runtimeLoading || actionLoading}
              className={`px-2 py-1 text-xs rounded transition-colors disabled:opacity-50 ${
                control.spawn.paused
                  ? isDark
                    ? "bg-green-700 text-green-100 hover:bg-green-600"
                    : "bg-green-100 text-green-700 hover:bg-green-200"
                  : isDark
                    ? "bg-amber-700 text-amber-100 hover:bg-amber-600"
                    : "bg-amber-100 text-amber-700 hover:bg-amber-200"
              }`}
            >
              {control.spawn.paused
                ? t("agent.runtime.resumeSpawn")
                : t("agent.runtime.pauseSpawn")}
            </button>
          )}
          <button
            onClick={() => void loadRuntime()}
            disabled={runtimeLoading || actionLoading}
            className={`px-2 py-1 text-xs rounded transition-colors disabled:opacity-50 ${
              isDark
                ? "bg-gray-700 text-gray-300 hover:bg-gray-600"
                : "bg-gray-100 text-gray-600 hover:bg-gray-200"
            }`}
          >
            {runtimeLoading ? t("agent.runtime.refreshing") : t("common.refresh")}
          </button>
        </div>
      </div>

      {loadError && (
        <div
          className={`mb-2 text-xs ${isDark ? "text-red-300" : "text-red-600"}`}
          role="alert"
        >
          {t("agent.runtime.loadFailed")}
        </div>
      )}
      {actionError && (
        <div
          className={`mb-2 text-xs ${isDark ? "text-red-300" : "text-red-600"}`}
          role="alert"
        >
          {t("agent.runtime.actionFailed")}
        </div>
      )}

      {/* 活跃代理（内存投影；`/v1/agents/control`） */}
      <div
        className={`text-xs mb-3 ${isDark ? "text-gray-400" : "text-gray-500"}`}
      >
        {t("agent.runtime.activeLabel", {
          n: control?.agents.length ?? 0,
        })}
        {control && control.agents.length > 0 && (
          <span className="ml-2">
            {control.agents
              .map((a) => `${statusIcon(a.status)} ${a.roleAgentId ?? a.type}`)
              .join("  ")}
          </span>
        )}
      </div>

      {/* 最近运行（磁盘台账；`/v1/agents/runs`） */}
      {runs.length === 0 ? (
        <div
          className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
        >
          {t("agent.runtime.noRuns")}
        </div>
      ) : (
        <div
          className={`rounded border divide-y ${
            isDark
              ? "border-gray-700 divide-gray-700"
              : "border-gray-200 divide-gray-100"
          }`}
        >
          {runs.map((run) => (
            <div key={run.toolCallId} className="px-3 py-2 text-xs">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span>{statusIcon(run.status)}</span>
                  <span
                    className={`font-medium ${isDark ? "text-gray-200" : "text-gray-700"}`}
                  >
                    {run.agentType}
                  </span>
                  <span
                    className={`truncate ${isDark ? "text-gray-400" : "text-gray-500"}`}
                  >
                    {run.name}
                  </span>
                  {run.batchId && (
                    <span
                      className={`px-1.5 py-0.5 rounded ${
                        isDark
                          ? "bg-gray-700 text-gray-400"
                          : "bg-gray-100 text-gray-500"
                      }`}
                    >
                      {t("agent.runtime.batchTask", {
                        key: run.taskKey ?? "-",
                      })}
                    </span>
                  )}
                </div>
                <div
                  className={`flex items-center gap-3 flex-shrink-0 ${isDark ? "text-gray-400" : "text-gray-500"}`}
                >
                  <span title={t("agent.runtime.sourceTooltip")}>
                    {descriptorSourceLabel(run.descriptorSource, t)}
                  </span>
                  <span>{formatTime(run.startedAt)}</span>
                </div>
              </div>
              {/* 失败归因（接线期③ ③-A）：仅未完成 run 且可归因时出现 */}
              {run.attribution && (
                <div
                  className={`mt-1 truncate ${isDark ? "text-amber-300" : "text-amber-700"}`}
                  title={attributionTooltip(run.attribution, t)}
                >
                  {formatAttribution(run.attribution, t)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
