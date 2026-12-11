// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * PdcaActivityStrip — PDCA 共享辅助（事件白名单 / 阶段胶囊元信息 / 会话匹配判定）
 *
 * ## 历史与现状（2026-09-27，P2-3 死代码清理）
 *
 * 原文件同时承载「输入区上方 PDCA 实时活动条」组件（P0-3，C1/C2，2026-09-06）。
 * 该组件已被 `PdcaWorkflowCard`（聊天正文内富块）取代，**组件本体零引用**，
 * 清理时一并删除其专属子组件 `AutoLaunchedBanner` 与 `useState`/`useMemo`/store 订阅。
 *
 * 现本文件**只保留被 4 处复用的具名导出**（`PdcaWorkflowCard` / `usePdcaEntry` /
 * `usePdcaAutoAppend` / `ChatPdcaDrawer`）：
 *  - `PROGRESS_EVENT_TYPES` / `AUTO_LAUNCHED_TYPE`：事件类型白名单（镜像后端 PdcaLiveEvents）
 *  - `STAGE_META` / `DECISION_META` / `FALLBACK_META` / `stageMetaOf`：阶段胶囊元信息
 *  - `findLatestEvent`：timeline 倒序 + latest 兜底的会话匹配判定
 *  - `textOf`：主文本 + 状态文案
 *
 * 数据源仅 orchestrationStore（纯读真实 store）；无匹配返回 null。
 * ⚠️ 文件名为历史遗留（已无组件）：如需可另行重命名为 `pdcaLive.ts`（本轮未改，避免无谓 churn）。
 */

import type { PdcaLiveEventPayload } from "@/stores/orchestrationStore";

/** C1 活跃进度事件类型（镜像后端 PdcaLiveEvents.ts；auto_launched 由 C2 banner 单独呈现）。
 *  导出：ChatPdcaDrawer（C3）复用同一会话匹配判定，避免两份逻辑漂移 */
export const PROGRESS_EVENT_TYPES: string[] = [
  "pdca:stage:start",
  "pdca:stage:phase",
  "pdca:stage:complete",
  "pdca:stage:fail",
  "pdca:decision",
];

export const AUTO_LAUNCHED_TYPE = "pdca:auto_launched";

/**
 * N-3（2026-11-06 真机）：**终态**事件类型 —— 编排本轮已结束（完成 / 失败 / 中止）。
 *
 * 后端在链条终态统一发 `pdca:stage:complete`（`status` 取 completed/failed/cancelled），
 * 规划阶段失败补发 `pdca:stage:fail`。它们仍属于「活跃事件」用于渲染进度卡，
 * 但**不得**再被判定为"编排进行中"——否则完成后浮动栏永久显示「PDCA 编排进行中」
 * （真机 §N-3：`PLAN_PARSE_FAILED` 之后一直挂着）。
 */
export const TERMINAL_PDCA_EVENT_TYPES: string[] = [
  "pdca:stage:complete",
  "pdca:stage:fail",
];

/** 该事件是否代表编排本轮**已结束** */
export function isTerminalPdcaEvent(ev: PdcaLiveEventPayload): boolean {
  return TERMINAL_PDCA_EVENT_TYPES.includes(ev.type);
}

/**
 * S3（2026-12-11）：后端终态回执 `metadata.pdcaTerminal.status` 的**终态**取值。
 * `paused`（等审批）不在其中：审批后续跑，本轮并未结束。
 */
const TERMINAL_RUN_STATUS: readonly string[] = [
  "completed",
  "failed",
  "cancelled",
];

/**
 * 2026-12-11（真机 `session_mxhtsz9ea02caf5fca`）：最近一条 **PDCA 终态回执**的时间戳。
 *
 * 终态回执由后端以 `metadata.taskType === 'pdca-final'` 落盘（**持久化标记**，不做文案匹配）。
 * 实时事件通道是内存 + SSE：刷新/重连后事件流为空，或最后一条是残留的非终态心跳
 * ⇒ 只凭实时事件会让浮动栏永久显示「PDCA 编排进行中」，与同一屏里已落盘的
 * 「编排任务完成 5/5」自相矛盾（EV-EC-O4：用户可见状态必须与后端同源）。
 *
 * @returns 无终态回执 ⇒ `undefined`
 */
export function latestPdcaTerminalAt(
  messages: Array<{
    timestamp?: number;
    metadata?: Record<string, unknown>;
  }>,
): number | undefined {
  let latest: number | undefined;
  for (const message of messages) {
    const metadata = message.metadata;
    // 只认终态回执（结构化标记，不做文案匹配）
    if (metadata?.["taskType"] !== "pdca-final") continue;
    // S3（2026-12-11）：回执上的 `pdcaTerminal.status` 是终态的**结构化判据**；
    // `paused`（等审批）不是终态 —— 从同一个 callSeq 续跑后本轮仍在进行。
    const terminal = metadata["pdcaTerminal"] as
      | { status?: unknown }
      | undefined;
    if (terminal && !TERMINAL_RUN_STATUS.includes(String(terminal.status))) {
      continue;
    }
    const at = typeof message.timestamp === "number" ? message.timestamp : 0;
    if (latest === undefined || at > latest) latest = at;
  }
  return latest;
}

/**
 * N-3 + 批次 14（P2-A/P2-D）：会话的 PDCA 入口判定（纯函数；`usePdcaEntry` 与单测共用）。
 *
 * 同一事件源拆成两个判据（不新增第二份匹配逻辑）：
 * - `active`：编排**仍在进行**（最新事件非终态）⇒ 浮动栏徽标常驻 / 「PDCA 编排进行中」；
 * - `available`：该会话**有 PDCA 可看** ⇒ 抽屉可渲染 / 消息卡「查看详情」可用。
 *   两个来源：实时事件（含终态）**或**消息里持久化的 `pdca_workflow` 卡片
 *   （`hasPersistedCard`，P2-D）—— 刷新页面后内存事件流为空，但卡片仍在，
 *   入口不能退化成死按钮。
 *
 * 原实现只给 `visible = 有事件 && 非终态`：终态后徽标消失、抽屉因 `visible=false`
 * 永久不可达 —— 而「抽屉是唯一进度详情来源」在终态必须仍然成立（批次 14 硬规则 3）。
 */
export function resolvePdcaEntry(
  timeline: PdcaLiveEventPayload[],
  latest: Record<string, PdcaLiveEventPayload>,
  sessionId: string | undefined,
  hasPersistedCard = false,
  /** 见 `latestPdcaTerminalAt`：更晚落盘的终态回执 ⇒ 本轮已结束（压过残留的实时心跳） */
  persistedTerminalAt?: number,
): { active: boolean; available: boolean; taskId?: string } {
  if (!sessionId) return { active: false, available: false };
  const ev = findLatestEvent(timeline, latest, sessionId, [
    ...PROGRESS_EVENT_TYPES,
    AUTO_LAUNCHED_TYPE,
  ]);
  if (!ev) {
    // 无实时事件：只凭持久化卡片判"可看"；**不得**据此判进行中（历史卡片不是运行态）
    return { active: false, available: hasPersistedCard };
  }
  // 终态回执晚于该实时事件 ⇒ 事件是残留心跳，本轮已经结束
  const finishedByReceipt =
    typeof persistedTerminalAt === "number" && persistedTerminalAt >= ev.time;
  return {
    active: !isTerminalPdcaEvent(ev) && !finishedByReceipt,
    available: true,
    taskId: ev.taskId ?? ev.planId ?? undefined,
  };
}

/** 阶段胶囊元信息结构（PdcaWorkflowCard 复用，P2-A）
 *  `label` 为语言中立字面量（Plan/Do/Check/Act、PDCA）；需翻译的文案走 `labelKey`，
 *  由渲染处经 `metaLabel` 解析（i18n 残留收尾）。 */
export type StageMeta = {
  icon: string;
  label?: string;
  labelKey?: string;
  capsule: string;
};

/** 阶段胶囊元信息：data.stage → Plan→Do→Check→Act
 *  导出：PdcaWorkflowCard 复用（P2-A，移私有为导出，避免复制） */
export const STAGE_META: Record<string, StageMeta> = {
  plan: {
    icon: "📋",
    label: "Plan",
    capsule:
      "bg-blue-100/80 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300",
  },
  execute: {
    icon: "🏗",
    label: "Do",
    capsule:
      "bg-orange-100/80 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300",
  },
  review: {
    icon: "🔍",
    label: "Check",
    capsule:
      "bg-purple-100/80 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300",
  },
  decide: {
    icon: "✅",
    label: "Act",
    capsule:
      "bg-green-100/80 text-green-700 dark:bg-green-900/40 dark:text-green-300",
  },
};

export const DECISION_META: StageMeta = {
  icon: "⚖",
  labelKey: "chat.pdcaDecision",
  capsule:
    "bg-amber-100/80 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
};

export const FALLBACK_META: StageMeta = {
  icon: "🧩",
  label: "PDCA",
  capsule: "bg-gray-100/80 text-gray-600 dark:bg-gray-800 dark:text-gray-300",
};

/** 胶囊文案解析：`labelKey` 优先（需渲染处提供 t），否则用语言中立字面量 */
export function metaLabel(meta: StageMeta, t: (key: string) => string): string {
  return meta.labelKey ? t(meta.labelKey) : (meta.label ?? "");
}

/** 从 timeline（有序尾部 200 条）倒序取最新匹配；replay 只写 latest 时以 latest 兜底
 *  导出：ChatPdcaDrawer（C3）复用 */
export function findLatestEvent(
  timeline: PdcaLiveEventPayload[],
  latest: Record<string, PdcaLiveEventPayload>,
  sessionId: string,
  types: string[],
): PdcaLiveEventPayload | null {
  const isMatch = (ev: PdcaLiveEventPayload): boolean =>
    ev.sessionId === sessionId && types.includes(ev.type);
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (isMatch(timeline[i])) return timeline[i];
  }
  const candidates = Object.values(latest).filter(isMatch);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.time - a.time);
  return candidates[0];
}

export function stageMetaOf(ev: PdcaLiveEventPayload): StageMeta {
  const stage = (ev.data?.stage as string | undefined) ?? "";
  if (STAGE_META[stage]) return STAGE_META[stage];
  if (ev.type === "pdca:decision") return DECISION_META;
  return FALLBACK_META;
}

/** 主文本：当前步骤 > 工具摘要 > message；状态文案，失败标红
 *  导出：PdcaWorkflowCard 复用
 *  状态文案返回**文案键** `statusKey`（由渲染处 t()），未登记状态回退后端原值
 *  `statusLiteral`（CS06，不臆造映射）。
 *  ⚠️ **不返回进度百分比**：百分比与计数只允许出现在抽屉的 `PdcaPipeline`
 *  （批次 14 硬规则 1 —— 消息卡走 SSE、抽屉走 REST，两源同显必漂移）。 */
export function textOf(ev: PdcaLiveEventPayload): {
  primary: string;
  statusKey: string;
  statusLiteral: string;
  failed: boolean;
} {
  const d = ev.data ?? {};
  const status = (d.status as string | undefined) ?? "";
  const primary =
    (d.currentStep as string | undefined) ??
    (d.toolSummary as string | undefined) ??
    (d.message as string | undefined) ??
    "";

  const failed = ev.type === "pdca:stage:fail" || status === "failed";
  let statusKey = "";
  if (ev.type === "pdca:stage:start") {
    statusKey =
      status === "completed" ? "chat.completed" : "chat.pdcaStageStarted";
  } else if (ev.type === "pdca:stage:phase") {
    statusKey =
      status === "failed"
        ? "chat.failed"
        : status === "completed"
          ? "chat.pdcaStageDone"
          : "chat.executing";
  } else if (ev.type === "pdca:stage:complete") {
    statusKey = "chat.completed";
  } else if (ev.type === "pdca:stage:fail") {
    statusKey = "chat.failed";
  } else if (ev.type === "pdca:decision") {
    statusKey = "chat.pdcaDecisionRouted";
  }
  return {
    primary,
    statusKey,
    statusLiteral: statusKey ? "" : status,
    failed,
  };
}
