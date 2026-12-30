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
 * toolsPanelModel — 工具可见性设置面板的**纯逻辑**（P3，2026-10-16 工具治理）
 *
 * 立项：`dev_docs/20261016/工具可见性治理方案-20261016.md` §3.5（每行必备 4 件）。
 * 抽出的目的：把"分组 / 三态流转 / 二次确认判据 / 原因文案映射"从 JSX 里剥出来 ⇒ 可单测
 * （与 `useSidebarCollapse.ts` 同法：**判据外移、动作留下**）。
 *
 * 三条口径约束：
 * - **原因枚举来自 `@shared/types`**（双端单一事实源）⇒ `Record<…>` 穷尽映射，新增取值即
 *   **编译失败**（强制补 zh/en 文案，而非静默漏渲染）；
 * - **分组派生自 `(覆写, effective)`**，不按工具类别手写分组表 —— 类别枚举属后端内部事实源；
 * - **不给假承诺**：`on` 对"未进生效工具面"（`conditional`）**无效** ⇒ 该行仍归入"不可见"组
 *   （而不是谎报为"已开启"）。
 */

import type {
  SharedShadowToolDisposition,
  SharedShadowToolReason,
  SharedToolVisibilityEntry,
  SharedToolVisibilityReason,
  SharedToolVisibilityRisk,
} from "@shared/types";
import type {
  ToolVisibilityOverrideValue,
  ToolVisibilityOverrides,
} from "../../services/toolService";

/** 原因 → i18n key（`Record` ⇒ 枚举新增取值时编译失败） */
export const TOOL_VISIBILITY_REASON_KEYS: Record<
  SharedToolVisibilityReason,
  string
> = {
  mandatory: "settings.toolsReasonMandatory",
  archived: "settings.toolsReasonArchived",
  "unregistered-category": "settings.toolsReasonUnregisteredCategory",
  "not-in-task-whitelist": "settings.toolsReasonNotInTaskWhitelist",
  "not-in-default-disclosure": "settings.toolsReasonNotInDefaultDisclosure",
  "not-in-minimal-surface": "settings.toolsReasonNotInMinimalSurface",
  "not-in-lean-surface": "settings.toolsReasonNotInLeanSurface",
  "capability-pack-off": "settings.toolsReasonCapabilityPackOff",
  "not-in-disclosure-budget": "settings.toolsReasonNotInDisclosureBudget",
  conditional: "settings.toolsReasonConditional",
  "feature-gate-off": "settings.toolsReasonFeatureGateOff",
  "user-off": "settings.toolsReasonUserOff",
  "user-on-bypass": "settings.toolsReasonUserOnBypass",
};

/** 徽标色调（仅样式，不含文案） */
export type ToolReasonTone = "ok" | "neutral" | "warn" | "danger";

export const TOOL_VISIBILITY_REASON_TONES: Record<
  SharedToolVisibilityReason,
  ToolReasonTone
> = {
  mandatory: "ok",
  archived: "neutral",
  "unregistered-category": "danger",
  "not-in-task-whitelist": "neutral",
  "not-in-default-disclosure": "neutral",
  "not-in-minimal-surface": "neutral",
  "not-in-lean-surface": "neutral",
  "capability-pack-off": "warn",
  "not-in-disclosure-budget": "neutral",
  conditional: "warn",
  "feature-gate-off": "warn",
  "user-off": "danger",
  "user-on-bypass": "ok",
};

/** 徽标优先级（I-4：每行只显示**一个主因**；`conditional` 最根本 —— 没接线比类别不在白名单更前置） */
const PRIMARY_REASON_PRIORITY: readonly SharedToolVisibilityReason[] = [
  "conditional",
  "feature-gate-off",
  "archived",
  "unregistered-category",
  "not-in-task-whitelist",
  "not-in-default-disclosure",
  "not-in-minimal-surface",
  "not-in-lean-surface",
  "capability-pack-off",
  "not-in-disclosure-budget",
  "user-off",
  "user-on-bypass",
  "mandatory",
];

/**
 * 取该行的**主因**（无原因 ⇒ `null`）。
 *
 * 后端 `reasons` 保持完整（供诊断/搜索），渲染层只显示主因，避免一行挂多个徽标互相稀释。
 */
export function primaryReasonOf(
  entry: SharedToolVisibilityEntry,
): SharedToolVisibilityReason | null {
  for (const reason of PRIMARY_REASON_PRIORITY) {
    if (entry.reasons.includes(reason)) return reason;
  }
  return null;
}

/** 状态分组（`on` = 用户强制开启且**确实生效**；`unwired` = 未进生效工具面，PR-4） */
export type ToolVisibilityGroupId =
  "on" | "default" | "off" | "hidden" | "unwired";

/**
 * 分组判据（**派生**；顺序即优先级）。
 *
 * ⚠️ `conditional`（未进生效工具面）**优先归 `unwired`**（PR-4）：该组不渲染三态开关、
 * 只展示"未接线原因 + 处置方向"，避免用户对着一个永远无效的开关点来点去（假开关）。
 */
export function groupOf(
  entry: SharedToolVisibilityEntry,
  overrides: ToolVisibilityOverrides,
): ToolVisibilityGroupId {
  if (entry.registration === "conditional") return "unwired";
  const value = overrideValueOf(overrides, entry.name);
  if (value === "on") return entry.effective === "visible" ? "on" : "hidden";
  if (value === "off") return "off";
  return entry.effective === "visible" ? "default" : "hidden";
}

/**
 * P2（2026-11-21）：**按能力包分组**（与可见性分组并列的另一种视图）。
 *
 * 只做「排序 + 分桶」，不改 `groupOf` / 三态 / 统计口径；未归包的条目统一置底。
 * 包名来自后端报表（`entry.pack`），前端不维护包清单（避免与 `CAPABILITY_PACKS` 漂移）。
 */
export interface ToolPackGroup {
  /** 包名；空串 = 未归包（常驻 / 未归档项） */
  pack: string;
  entries: SharedToolVisibilityEntry[];
}

export function groupByPack(
  entries: readonly SharedToolVisibilityEntry[],
): ToolPackGroup[] {
  const buckets = new Map<string, SharedToolVisibilityEntry[]>();
  for (const entry of entries) {
    const key = entry.pack ?? "";
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry);
    else buckets.set(key, [entry]);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === "") return 1; // 未归包置底
      if (b === "") return -1;
      return a < b ? -1 : 1;
    })
    .map(([pack, list]) => ({ pack, entries: list }));
}

/** 工具面档位 → i18n key（复用「工具面」选择器文案；未知档位原样展示） */
export const TOOL_PROFILE_LABEL_KEYS: Record<string, string> = {
  minimal: "settings.toolsSurfaceMinimal",
  lean: "settings.toolsSurfaceLean",
  standard: "settings.toolsSurfaceStandard",
  full: "settings.toolsSurfaceFull",
};

/** PR-4：影子工具"未接线原因" → i18n key（`Record` 穷尽，新增取值即编译失败） */
export const SHADOW_REASON_KEYS: Record<SharedShadowToolReason, string> = {
  stub: "settings.toolsShadowReasonStub",
  duplicate: "settings.toolsShadowReasonDuplicate",
  "awaiting-provider": "settings.toolsShadowReasonAwaitingProvider",
  "needs-rewrite": "settings.toolsShadowReasonNeedsRewrite",
};

/** PR-4：影子工具"处置方向" → i18n key */
export const SHADOW_DISPOSITION_KEYS: Record<
  SharedShadowToolDisposition,
  string
> = {
  retire: "settings.toolsShadowDispositionRetire",
  rewrite: "settings.toolsShadowDispositionRewrite",
  "awaiting-provider": "settings.toolsShadowDispositionAwaitingProvider",
  wired: "settings.toolsShadowDispositionWired",
};

/** 取某工具的覆写值（缺省 = `auto`） */
export function overrideValueOf(
  overrides: ToolVisibilityOverrides,
  name: string,
): ToolVisibilityOverrideValue {
  const value = overrides[name];
  return value === "on" || value === "off" ? value : "auto";
}

/**
 * 生成**新**覆写表（不可变；`auto` ⇒ **删除该键**，与后端"只含 on/off"的归一化口径一致）。
 */
export function withOverride(
  overrides: ToolVisibilityOverrides,
  name: string,
  value: ToolVisibilityOverrideValue,
): ToolVisibilityOverrides {
  const next: ToolVisibilityOverrides = { ...overrides };
  if (value === "auto") delete next[name];
  else next[name] = value;
  return next;
}

/**
 * 按可见性报表归一原始覆写表（#695，与后端 `normalizeToolVisibilityOverrides` 同口径）：
 * - 丢弃报表中不存在的未知 / 已移除工具名；
 * - 丢弃恒保留工具（`reasons` 含 `mandatory`）的 `off`（保留其 `on`）。
 */
export function reconcileOverridesWithReport(
  entries: readonly SharedToolVisibilityEntry[],
  overrides: ToolVisibilityOverrides,
): ToolVisibilityOverrides {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const out: ToolVisibilityOverrides = {};
  for (const [name, value] of Object.entries(overrides)) {
    const entry = byName.get(name);
    if (!entry) continue;
    if (value === "off" && entry.reasons.includes("mandatory")) continue;
    out[name] = value;
  }
  return out;
}

/**
 * 是否需要**二次确认**：把**高风险**工具**新开为可见**时要求确认。
 *
 * 文案必须含"可见不代表放行，写操作仍需审批"（方案 §3.5 第 3 件 / 风险 R1）——
 * 本层只改可见性，**永不**触碰审批与 PathGuard。
 */
export function requiresRiskConfirm(
  entry: SharedToolVisibilityEntry,
  next: ToolVisibilityOverrideValue,
): boolean {
  return next === "on" && entry.risk === "high";
}

/**
 * 2026-12-02：风险徽标的**展示档**。
 *
 * `browser` / `computer_use` 这类按操作分档的工具，整工具 `risk=high` 只是最坏档；
 * 读动作实际按 `read` 放行 ⇒ 设置页显示「按操作」，不误导成"整工具都危险"。
 * 中风险的 `pdf`（extract/info 只读、generate 才写）同理。
 * 低风险且按操作（`sleep` 全动作只读）不显示徽标。二次确认仍按 `risk === 'high'`
 * 触发（`requiresRiskConfirm`），不受本展示影响。
 *
 * 档位直接复用共享风险取值（`Exclude<…, "low">`）⇒ 不另立"未评估"字面量
 * （状态词汇唯一事实源在 `stateMachineCatalog.ts`，见 `lint:state-ratchet`）。
 */
export type ToolRiskBadge =
  Exclude<SharedToolVisibilityRisk, "low"> | "per-action" | null;

export function riskBadgeOf(entry: SharedToolVisibilityEntry): ToolRiskBadge {
  // 低风险不打扰（含全部动作只读的 `sleep`：按操作也没有需要提醒的写档）
  if (entry.risk === "low") return null;
  // 按操作分档：整工具档位只是最坏档 ⇒ 显示「按操作」，避免把只读动作误标成写/高危
  if (entry.riskPerAction === true) return "per-action";
  return entry.risk;
}

/** 搜索过滤（名字 / 类别 / 原因词 / 描述 / 能力包 命中即保留；大小写不敏感） */
export function filterEntries(
  entries: readonly SharedToolVisibilityEntry[],
  query: string,
): SharedToolVisibilityEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  return entries.filter(
    (e) =>
      e.name.toLowerCase().includes(q) ||
      e.category.toLowerCase().includes(q) ||
      e.reasons.some((r) => r.toLowerCase().includes(q)) ||
      (e.description?.toLowerCase().includes(q) ?? false) ||
      (e.pack?.toLowerCase().includes(q) ?? false),
  );
}

/** issue #855：工具可见性面板状态筛选 */
export type ToolStatusFilter =
  | "all"
  | "visible"
  | "hidden"
  | "forced-on"
  | "forced-off"
  | "unwired"
  | "overridden";

/** issue #855：风险筛选（写操作对应 medium 风险档） */
export type ToolRiskFilter =
  "all" | "high" | "write" | "unknown" | "per-action";

export function matchesStatusFilter(
  entry: SharedToolVisibilityEntry,
  overrides: ToolVisibilityOverrides,
  filter: ToolStatusFilter,
): boolean {
  const group = groupOf(entry, overrides);
  switch (filter) {
    case "all":
      return true;
    case "visible":
      return entry.effective === "visible";
    case "hidden":
      return entry.effective === "hidden";
    case "forced-on":
      return group === "on";
    case "forced-off":
      return group === "off";
    case "unwired":
      return group === "unwired";
    case "overridden":
      return overrideValueOf(overrides, entry.name) !== "auto";
  }
}

export function matchesRiskFilter(
  entry: SharedToolVisibilityEntry,
  filter: ToolRiskFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "high":
      return riskBadgeOf(entry) === "high";
    case "write":
      return riskBadgeOf(entry) === "medium";
    case "unknown":
      return riskBadgeOf(entry) === "unknown";
    case "per-action":
      return riskBadgeOf(entry) === "per-action";
  }
}

export function filterEntriesByFilters(
  entries: readonly SharedToolVisibilityEntry[],
  overrides: ToolVisibilityOverrides,
  filters: {
    query?: string;
    status?: ToolStatusFilter;
    risk?: ToolRiskFilter;
  } = {},
): SharedToolVisibilityEntry[] {
  const byQuery = filterEntries(entries, filters.query ?? "");
  const status = filters.status ?? "all";
  const risk = filters.risk ?? "all";
  return byQuery.filter(
    (entry) =>
      matchesStatusFilter(entry, overrides, status) &&
      matchesRiskFilter(entry, risk),
  );
}

/** issue #855：是否有可重置覆写（空覆写不重复写入） */
export function hasOverrides(overrides: ToolVisibilityOverrides): boolean {
  return Object.keys(overrides).length > 0;
}

/** 分组统计（供分组标题与总览使用） */
export interface ToolsPanelSummary {
  total: number;
  /** 最终对模型可见（含 `on` 生效者） */
  visible: number;
  /** 用户强制开启且生效 */
  forcedOn: number;
  /** 用户强制关闭 */
  forcedOff: number;
  /** 未进生效工具面（覆写也无效） */
  conditional: number;
}

export function summarize(
  entries: readonly SharedToolVisibilityEntry[],
  overrides: ToolVisibilityOverrides,
): ToolsPanelSummary {
  let visible = 0;
  let forcedOn = 0;
  let forcedOff = 0;
  let conditional = 0;
  for (const e of entries) {
    if (e.effective === "visible") visible++;
    const group = groupOf(e, overrides);
    if (group === "on") forcedOn++;
    if (group === "off") forcedOff++;
    if (e.registration === "conditional") conditional++;
  }
  return { total: entries.length, visible, forcedOn, forcedOff, conditional };
}

/**
 * P2（2026-10-29）：工具描述是**给模型看的 Markdown**（含 `**强调**`、换行、编号列表，
 * 见 `app/src/tools/AskUserQuestionTool/AskUserQuestionTool.ts` 的 `description`），
 * 列表行直接渲染会出现满屏 `**` 与 `\n`。此处把它压成单行可读摘要（仅展示用，不改原描述）。
 */
export function toPlainSummary(md: string): string {
  return (
    md
      .replace(/```[\s\S]*?```/g, " ") // 代码块整体去掉
      .replace(/^[ \t]*[-*+]\s+/gm, "") // 无序列表符号
      // 强调 / 标题 / 行内代码标记；保留 `_`（snake_case 参数名/工具名，见 #832）
      .replace(/~~|[*`#>]/g, "")
      .replace(/\s*\r?\n\s*/g, " ") // 换行压成空格
      .replace(/\s{2,}/g, " ")
      .trim()
  );
}
