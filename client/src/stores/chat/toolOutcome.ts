/**
 * 工具调用结果态 —— **单一派生实现**（批次 4 / B3，2026-11-24）。
 *
 * 缺口：同一工具调用在不同展示面（组头 `ToolExecutionGroup` / 工具卡 `ToolCallGroup` /
 * 行内标签 `ToolInlineTags` / 日志面板 `LogTab`）各自判"完成/中断/未知"，判据 3–4 套 ⇒
 * 真机上同一调用可同时显示「已完成」「已中断」「未知工具」。本模块把判据收敛为**一次**。
 *
 * 判定顺序（固定，避免各面自行解释）：
 * 1. `pending_approval`：`pendingApproval === true` 且对应审批卡**未落定**；
 * 2. `running`：`status === 'running'`（调用方明确 `isStreaming === false` 时视为中断 ——
 *    流已结束仍停在 running，说明没有终态事件）；
 * 3. `failed` / `completed`：终态；
 * 4. `interrupted`：无终态（审批已落定但无结果、历史残留、工具已取消）；
 * 5. `unknown`：连调用对象都没有。
 */

import { TOOL_FAILURE_KIND } from "@shared/types";

/** 运行中工具结果态取值（消费方引用常量，避免散落状态字面量） */
export const TOOL_OUTCOME_RUNNING = "running" as const;

/** 工具调用结果态（展示层唯一词汇表） */
export type ToolOutcome =
  | "pending_approval"
  | "running"
  | "completed"
  | "failed"
  /**
   * 2026-12-02：**有归因但非硬失败**（`not_found` / `permission_denied` /
   * `env_unavailable` / `sandbox_denied` / `tool_error` / `aborted` …）。
   * 数据层 `isError=false`，因此不能谎报「失败」；但也绝不能显示 ✅（实测：
   * 文件不存在时组头显示「✅ 过程 · 读取 1 个文件」）。
   */
  | "not_success"
  | "interrupted"
  | "unknown";

/**
 * 派生所需的**结构子集**（`ToolCall` 与日志面板 `ToolCallRecord` 都满足）。
 *
 * 只读结构化字段（CS02）：禁止按 result 文案 / 工具名文案推断状态。
 */
export interface ToolOutcomeSource {
  status?: string;
  pendingApproval?: boolean;
  inboxId?: string;
  result?: unknown;
  /** 结构化失败归因（`not_found` 等，见 INV-EC-O2） */
  failureKind?: string;
  /**
   * 2026-12-04（真机 `session_mx750bpp9ba2bf2918`）：审批已回执的状态。
   *
   * `replied` + 无终态结果 = **续跑在飞**（批准后后端继续执行，结果尚未落盘）；
   * 此时不得按「流已结束却无终态」判 `interrupted`，否则批准后立刻显示「已中断」。
   * `expired` = 从未执行，仍按中断（未执行）展示。
   */
  approvalStatus?: "replied" | "expired";
}

export interface DeriveToolOutcomeOptions {
  /**
   * 该调用是否**仍在流式执行**。
   * 显式给 `false` 且 `status === 'running'` ⇒ 判为 `interrupted`（流已结束却无终态）；
   * 不给（`undefined`）⇒ 保持 `running`，不擅自推断。
   */
  isStreaming?: boolean;
  /** 已落定（已处理/已过期）审批的 inboxId 集合；未提供 ⇒ 只按标记判 */
  resolvedInboxIds?: ReadonlySet<string>;
}

/** 派生单个工具调用的结果态 */
export function deriveToolOutcome(
  toolCall: ToolOutcomeSource | undefined,
  options: DeriveToolOutcomeOptions = {},
): ToolOutcome {
  if (!toolCall) return "unknown";

  const resolved =
    typeof toolCall.inboxId === "string" &&
    options.resolvedInboxIds?.has(toolCall.inboxId) === true;
  if (toolCall.pendingApproval === true && !resolved) return "pending_approval";

  if (toolCall.status === "running") {
    // 2026-12-04：已批准 ⇒ 后端续跑中；结果未到不得判「中断」（真机：批准后组头
    // 立即显示「已中断」，与审批卡「已批准，正在执行…」自相矛盾）。
    if (toolCall.approvalStatus === "replied") return "running";
    return options.isStreaming === false ? "interrupted" : "running";
  }
  if (toolCall.status === "canceled") return "interrupted";
  if (toolCall.status === "failed") return "failed";
  // 2026-12-02：有归因但 isError=false（not_found / 拦截 / 环境不可用…）⇒ 非成功，不谎报完成
  if (toolCall.failureKind) return "not_success";
  if (toolCall.status === "completed") return "completed";
  // 无显式状态但有结果 ⇒ 事实上已完成（消息级 tool_calls 兜底路径常见）
  if (toolCall.result !== undefined) return "completed";
  // 其余（审批已落定无结果 / 历史残留）⇒ 中断，不谎报完成或执行中
  return "interrupted";
}

/** 组级聚合结果（比 `ToolOutcome` 多一个 `empty`） */
export type ToolGroupOutcome = ToolOutcome | "empty";

/**
 * 失败归因 → i18n key + 中文兜底（工具卡徽标用；未知值回退「未成功」）。
 *
 * 只做**展示映射**，不参与状态判定（判定仍只看结构化 `failureKind` 是否存在）。
 */
export function toolFailureKindLabel(kind?: string): {
  key: string;
  defaultLabel: string;
} {
  switch (kind) {
    case TOOL_FAILURE_KIND.NOT_FOUND:
      return { key: "chat.failureKind.notFound", defaultLabel: "未找到" };
    case TOOL_FAILURE_KIND.PERMISSION_DENIED:
    case TOOL_FAILURE_KIND.SAFETY_BLOCKED:
      return { key: "chat.failureKind.denied", defaultLabel: "已拦截" };
    case TOOL_FAILURE_KIND.ENV_UNAVAILABLE:
      return {
        key: "chat.failureKind.envUnavailable",
        defaultLabel: "环境不可用",
      };
    case TOOL_FAILURE_KIND.SANDBOX_DENIED:
      return {
        key: "chat.failureKind.sandboxDenied",
        defaultLabel: "沙箱拒绝",
      };
    case TOOL_FAILURE_KIND.ABORTED:
      return { key: "chat.failureKind.aborted", defaultLabel: "已中止" };
    case TOOL_FAILURE_KIND.TOOL_ERROR:
      return { key: "chat.failureKind.toolError", defaultLabel: "执行出错" };
    default:
      return { key: "chat.notSuccess", defaultLabel: "未成功" };
  }
}

interface GroupBlock {
  type?: string;
  isStreaming?: boolean;
  toolCall?: ToolOutcomeSource;
}

/**
 * 派生一组工具调用的**组头状态**。
 *
 * 未决态优先：`running` > `pending_approval`（有活在跑/等待审批时不能被历史终态盖住）。
 * 全部已决时按**最后一条有终态的工具调用**决定组头（#1879）：较早失败但后续已恢复并
 * 产出最终回答的组不再永久标红「失败」；展开后的各工具卡仍保留自身真实状态。
 */
export function deriveGroupOutcome(
  blocks: ReadonlyArray<GroupBlock>,
  options: Omit<DeriveToolOutcomeOptions, "isStreaming"> = {},
): ToolGroupOutcome {
  let hasTool = false;
  let outcomes: ToolOutcome[] = [];
  for (const b of blocks) {
    if (b.type !== "tool_call") continue;
    hasTool = true;
    outcomes.push(
      deriveToolOutcome(b.toolCall, {
        ...options,
        isStreaming: b.isStreaming,
      }),
    );
  }
  if (!hasTool) return "empty";

  if (outcomes.includes("running")) return "running";
  if (outcomes.includes("pending_approval")) return "pending_approval";

  const TERMINAL: ReadonlySet<ToolOutcome> = new Set([
    "failed",
    "not_success",
    "interrupted",
    "completed",
  ]);
  for (let i = outcomes.length - 1; i >= 0; i -= 1) {
    if (TERMINAL.has(outcomes[i])) return outcomes[i];
  }
  return "completed";
}

/**
 * 「过程组」入口的状态提示（2026-12-02，方案 1）。
 *
 * 为什么放在本文件：组状态词（`running` / `failed` …）的唯一判定与词汇都在这里，
 * 展示层只消费结论，避免在 UI 组件里散落状态字面量（`lint:state-ratchet`）。
 */
export interface ProcessGateHint {
  tone: "neutral" | "warn" | "danger";
  /** 是否仍在执行（入口显示脉冲点） */
  running: boolean;
  /** 入口文案的 i18n key 后缀；`null` ⇒ 只显示「查看过程」 */
  statusKey:
    | "executing"
    | "pendingApproval"
    | "failed"
    | "notSuccess"
    | "interrupted"
    | null;
}

export function processGateHint(outcome: ToolGroupOutcome): ProcessGateHint {
  if (outcome === "running") {
    return { tone: "warn", running: true, statusKey: "executing" };
  }
  if (outcome === "pending_approval") {
    return { tone: "warn", running: false, statusKey: "pendingApproval" };
  }
  if (outcome === "failed") {
    return { tone: "danger", running: false, statusKey: "failed" };
  }
  if (outcome === "not_success") {
    return { tone: "warn", running: false, statusKey: "notSuccess" };
  }
  if (outcome === "interrupted") {
    return { tone: "warn", running: false, statusKey: "interrupted" };
  }
  return { tone: "neutral", running: false, statusKey: null };
}
