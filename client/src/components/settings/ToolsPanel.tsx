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
 * ToolsPanel — **工具可见性**设置面板（P3，2026-10-16 工具治理）
 *
 * 立项：`dev_docs/20261016/工具可见性治理方案-20261016.md` §3.5（用户已裁定 Q1–Q4）。
 *
 * ## 它解决什么
 * 内置工具"静默消失"有 4 道门（注册 / 可见 / 延迟 / 检索），而此前**用户侧没有任何通路**
 * 既看不见"为什么没了"、也改不动（`GET /v1/tools` 只答"装了什么"）。本面板 = 报表
 * （`GET /v1/tools/visibility`，**只读解释**）+ 三态覆写（`PUT /v1/settings/tools`）。
 *
 * ## 每行必备 4 件（缺一即又成"改了没用的假开关"）
 * 1. 三态控件：跟随任务 / 强制可见 / 强制不可见
 * 2. 实时状态 + **结构化原因**徽标（直接渲染后端 `reasons`，不在前端复算判定）
 * 3. 风险标识：`risk === 'high'` ⇒ 红色 + **二次确认**（文案含"可见不代表放行"）
 * 4. `conditional`（未进生效工具面）行**明确标注**"覆写无效"，且如实归入"不可见"组
 *
 * ## 两条硬边界
 * - **可见性 ≠ 授权**：本层只决定"模型能不能看见"；命令执行 / 文件写入**仍走审批与 PathGuard**
 *   （本面板不发任何授权、不写任何白名单）；
 * - **不给假承诺**：对 `conditional` 工具开启覆写后端**不会**生效 ⇒ 面板显示"已开启但无效"
 *   而非"已开启"。
 *
 * 纯逻辑（分组 / 三态流转 / 二次确认判据 / 原因文案映射）在 `toolsPanelModel.ts`（可单测）。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SharedToolVisibilityEntry } from "@shared/types";
import {
  toolService,
  type ToolSurfaceProfile,
  type ToolVisibilityOverrideValue,
  type ToolVisibilityOverrides,
} from "../../services/toolService";
import { ConfigSection } from "./ConfigComponents";
import {
  SHADOW_DISPOSITION_KEYS,
  SHADOW_REASON_KEYS,
  TOOL_PROFILE_LABEL_KEYS,
  TOOL_VISIBILITY_REASON_KEYS,
  TOOL_VISIBILITY_REASON_TONES,
  filterEntriesByFilters,
  groupByPack,
  groupOf,
  hasOverrides,
  overrideValueOf,
  primaryReasonOf,
  reconcileOverridesWithReport,
  requiresRiskConfirm,
  riskBadgeOf,
  summarize,
  toPlainSummary,
  withOverride,
  type ToolReasonTone,
  type ToolRiskFilter,
  type ToolStatusFilter,
  type ToolVisibilityGroupId,
} from "./toolsPanelModel";

export interface ToolsPanelProps {
  isDark: boolean;
}

/** 分组顺序（用户显式选择在前；未接线组置底且默认折叠，PR-4） */
const GROUP_ORDER: ToolVisibilityGroupId[] = [
  "on",
  "default",
  "hidden",
  "off",
  "unwired",
];

const GROUP_TITLE_KEYS: Record<ToolVisibilityGroupId, string> = {
  on: "settings.toolsGroupOn",
  default: "settings.toolsGroupDefault",
  hidden: "settings.toolsGroupHidden",
  off: "settings.toolsGroupOff",
  unwired: "settings.toolsGroupUnwired",
};

/** 大分组首开默认折叠阈值（2026-12-21：避免 107 项工具一次性全部挂载） */
const GROUP_COLLAPSE_THRESHOLD = 30;

/** C2（2026-11-21）：工具面档位选项（顺序 = 由紧到松；2026-12-28 增 lean） */
const SURFACE_OPTIONS: Array<{ value: ToolSurfaceProfile; labelKey: string }> =
  [
    { value: "minimal", labelKey: "settings.toolsSurfaceMinimal" },
    { value: "lean", labelKey: "settings.toolsSurfaceLean" },
    { value: "standard", labelKey: "settings.toolsSurfaceStandard" },
    { value: "full", labelKey: "settings.toolsSurfaceFull" },
  ];

/** issue #831：任务类型预览选项（仅面板展示，不写全局配置） */
const TASK_TYPE_PREVIEW_OPTIONS: ReadonlyArray<{
  value: string;
  labelKey: string;
}> = [
  { value: "default", labelKey: "settings.toolsTaskTypeDefault" },
  { value: "chat", labelKey: "settings.toolsTaskTypeChat" },
  { value: "coding", labelKey: "settings.toolsTaskTypeCoding" },
  { value: "agent", labelKey: "settings.toolsTaskTypeAgent" },
  { value: "local", labelKey: "settings.toolsTaskTypeLocal" },
];

const TONE_CLASS: Record<ToolReasonTone, string> = {
  ok: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300",
  neutral: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300",
  warn: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300",
  danger: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300",
};

function ToolsPanel({ isDark }: ToolsPanelProps) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<SharedToolVisibilityEntry[]>([]);
  const [overrides, setOverrides] = useState<ToolVisibilityOverrides>({});
  /** C2：工具面档位（`settings.toolSurface`；下一轮对话生效） */
  const [surface, setSurface] = useState<ToolSurfaceProfile>("standard");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [query, setQuery] = useState("");
  /** issue #831：预览任务类型（仅影响面板报表，不写配置） */
  const [previewTaskType, setPreviewTaskType] = useState("default");
  /** issue #855：状态 / 风险筛选与重置全部覆写确认 */
  const [statusFilter, setStatusFilter] = useState<ToolStatusFilter>("all");
  const [riskFilter, setRiskFilter] = useState<ToolRiskFilter>("all");
  const [pendingReset, setPendingReset] = useState(false);
  /** 待二次确认的高风险开启请求（方案 §3.5 第 3 件） */
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null);
  /**
   * 2026-12-21：分组折叠状态（覆盖默认展开策略）。
   * 默认：未接线组折叠；「不可见」组超过阈值时折叠；其余展开；搜索时强制展开全部（命中不被隐藏）。
   */
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<
    Partial<Record<ToolVisibilityGroupId, boolean>>
  >({});
  /** P2：分组视图（默认「按可见性」= 既有行为，不改三态/统计口径） */
  const [groupMode, setGroupMode] = useState<"visibility" | "pack">(
    "visibility",
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    setRefreshError(false);
    // #680：刷新时清理旧保存反馈与待确认状态，避免陈旧提示/确认框常驻
    setSaveError(false);
    setSaved(false);
    setPendingConfirm(null);
    setPendingReset(false);
    try {
      const [report, current, currentSurface] = await Promise.all([
        toolService.visibility({ taskType: previewTaskType }),
        toolService.getVisibilityOverrides(),
        toolService.getToolSurface(),
      ]);
      // 报表为空 ⇒ 后端不可达 / 未就绪（不臆造数据：CS04/CS06）
      if (report.length === 0) {
        setLoadError(true);
        return;
      }
      setEntries(report);
      // #695：按报表归一原始覆写（丢弃未知名与 mandatory off），避免 UI 与后端 effective 矛盾
      setOverrides(reconcileOverridesWithReport(report, current));
      setSurface(currentSurface);
    } catch {
      // #544：任一项读取失败 ⇒ 报加载失败，且不更新局部 overrides/surface/entries
      //（避免基于「空覆写表」编辑，保存时覆盖 settings.tools 里已有覆写）
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [previewTaskType]);

  useEffect(() => {
    void load();
  }, [load]);

  /** issue #831：切换任务类型预览，仅重拉报表（不写任何配置） */
  const switchTaskTypePreview = useCallback(
    async (nextTaskType: string) => {
      if (nextTaskType === previewTaskType) return;
      setPreviewTaskType(nextTaskType);
      setLoading(true);
      setLoadError(false);
      setRefreshError(false);
      setSaved(false);
      try {
        const report = await toolService.visibility({ taskType: nextTaskType });
        if (report.length === 0) throw new Error("empty visibility report");
        setEntries(report);
        setOverrides((prev) => reconcileOverridesWithReport(report, prev));
      } catch {
        setLoadError(true);
      } finally {
        setLoading(false);
      }
    },
    [previewTaskType],
  );

  /** issue #855：重置全部覆写（二次确认，保留工具面档位） */
  const resetAllOverrides = useCallback(async () => {
    if (!hasOverrides(overrides)) {
      setPendingReset(false);
      return;
    }
    setSaving(true);
    setSaveError(false);
    setRefreshError(false);
    setSaved(false);
    setPendingConfirm(null);
    try {
      await toolService.setVisibilityOverrides({});
      setOverrides({});
      try {
        const fresh = await toolService.visibility({
          taskType: previewTaskType,
        });
        if (fresh.length === 0) throw new Error("empty visibility report");
        setEntries(fresh);
        setSaved(true);
      } catch {
        setRefreshError(true);
      }
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
      setPendingReset(false);
    }
  }, [overrides, previewTaskType]);

  const commit = useCallback(
    async (name: string, value: ToolVisibilityOverrideValue) => {
      const next = withOverride(overrides, name, value);
      setSaving(true);
      setSaveError(false);
      setRefreshError(false);
      setSaved(false);
      try {
        await toolService.setVisibilityOverrides(next);
        setOverrides(next);
        // BUG-2（2026-10-16 P3 真机复验）：保存后**必须重拉报表** —— `entry.effective` 是
        // **后端**判定的权威结果（本地无法从 overrides 推出"是否真的生效"，`conditional`
        // 情况下 `on` 不生效）。此前只 `setOverrides` ⇒ 分组/徽标按陈旧的 `effective` 渲染，
        // 出现"已开启但无效"的错标，需手动刷新才正确。
        // 落盘是同步内存写（`ConfigManager.setConfigValue`）⇒ 紧接着的读即已是最新。
        try {
          const fresh = await toolService.visibility({
            taskType: previewTaskType,
          });
          if (fresh.length === 0) throw new Error("empty visibility report");
          setEntries(fresh);
          setSaved(true);
        } catch {
          // #544：保存已成功但刷新失败 ⇒ 不得谎报「已保存」并保留陈旧报表
          setRefreshError(true);
        }
      } catch {
        setSaveError(true);
      } finally {
        setSaving(false);
      }
    },
    [overrides, previewTaskType],
  );

  /**
   * 切换**工具面档位**（C2）。保存后重拉报表 —— 后端报表按当前档位判定
   *（`not-in-minimal-surface` 等原因随之出现），不重拉会让"可见/隐藏"与真实下发面分叉。
   */
  const commitSurface = useCallback(
    async (next: ToolSurfaceProfile) => {
      // #842：点击当前已选中的档位不发起无意义写入/刷新
      if (next === surface) return;
      setSaving(true);
      setSaveError(false);
      setRefreshError(false);
      setSaved(false);
      try {
        await toolService.setToolSurface(next);
        setSurface(next);
        try {
          const fresh = await toolService.visibility({
            taskType: previewTaskType,
          });
          if (fresh.length === 0) throw new Error("empty visibility report");
          setEntries(fresh);
          setSaved(true);
        } catch {
          // #544：档位已保存但报表刷新失败 ⇒ 如实提示刷新失败
          setRefreshError(true);
        }
      } catch {
        setSaveError(true);
      } finally {
        setSaving(false);
      }
    },
    [surface, previewTaskType],
  );

  /** 三态切换入口：高风险工具"新开为可见"先要一次确认 */
  const requestChange = useCallback(
    (entry: SharedToolVisibilityEntry, value: ToolVisibilityOverrideValue) => {
      // #842：点击当前已选中的状态不重复写入/确认
      if (overrideValueOf(overrides, entry.name) === value) return;
      // #695：恒保留工具不可被 off（与后端 normalize 同口径）
      if (value === "off" && entry.reasons.includes("mandatory")) return;
      if (requiresRiskConfirm(entry, value)) {
        setPendingConfirm(entry.name);
        return;
      }
      setPendingConfirm(null);
      void commit(entry.name, value);
    },
    [commit, overrides],
  );

  const visibleEntries = useMemo(
    () =>
      filterEntriesByFilters(entries, overrides, {
        query,
        status: statusFilter,
        risk: riskFilter,
      }),
    [entries, overrides, query, statusFilter, riskFilter],
  );
  const summary = useMemo(
    () => summarize(visibleEntries, overrides),
    [visibleEntries, overrides],
  );
  const grouped = useMemo(() => {
    const buckets: Record<ToolVisibilityGroupId, SharedToolVisibilityEntry[]> =
      {
        on: [],
        default: [],
        hidden: [],
        off: [],
        unwired: [],
      };
    for (const e of visibleEntries) buckets[groupOf(e, overrides)].push(e);
    return buckets;
  }, [visibleEntries, overrides]);
  /** P2：「按包」视图的分桶（包名升序、未归包置底） */
  const packGroups = useMemo(
    () => groupByPack(visibleEntries),
    [visibleEntries],
  );

  const textMuted = isDark ? "text-gray-400" : "text-gray-500";
  const rowBorder = isDark ? "border-gray-800" : "border-gray-100";

  function renderStateButtons(entry: SharedToolVisibilityEntry) {
    const current = overrideValueOf(overrides, entry.name);
    const mandatory = entry.reasons.includes("mandatory");
    const options: Array<{
      value: ToolVisibilityOverrideValue;
      label: string;
    }> = [
      { value: "auto", label: t("settings.toolsStateAuto") },
      { value: "on", label: t("settings.toolsStateOn") },
      { value: "off", label: t("settings.toolsStateOff") },
    ];
    return (
      <div
        className={`inline-flex rounded border ${rowBorder} overflow-hidden shrink-0`}
      >
        {options.map((opt) => {
          const active = opt.value === current;
          const disabled = saving || (mandatory && opt.value === "off");
          return (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              title={
                mandatory && opt.value === "off"
                  ? t("settings.toolsReasonMandatory")
                  : undefined
              }
              aria-pressed={active}
              onClick={() => requestChange(entry, opt.value)}
              className={`px-2 py-1 text-xs border-r last:border-r-0 ${rowBorder} ${
                active
                  ? "bg-blue-600 text-white"
                  : isDark
                    ? "hover:bg-gray-800 text-gray-300"
                    : "hover:bg-gray-50 text-gray-600"
              } ${disabled ? "opacity-60 cursor-not-allowed" : ""}`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    );
  }

  function renderRow(entry: SharedToolVisibilityEntry) {
    const current = overrideValueOf(overrides, entry.name);
    const visible = entry.effective === "visible";
    const isUnwired = entry.registration === "conditional";
    // I-4：渲染层只显示**一个主因**（`conditional` 优先）；完整 `reasons` 仍由后端提供供诊断
    const primaryReason = primaryReasonOf(entry);
    // ⚠️ 开启但无效（未进生效工具面）：如实标注，不谎报"已开启"
    const bypassIneffective = !isUnwired && current === "on" && !visible;
    // 2026-12-02：按操作分档的工具不把整工具标成最坏档（read 动作实际免审批）
    const riskBadge = riskBadgeOf(entry);
    return (
      <div
        key={entry.name}
        className={`px-3 py-2 border-b last:border-b-0 ${rowBorder}`}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <code className="text-sm font-medium">{entry.name}</code>
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.neutral}`}
              >
                {entry.category}
              </span>
              {/* P2：所属能力包 + 默认归属的工具面档位（后端下发，前端只渲染） */}
              {entry.pack && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.neutral}`}
                  title={t("settings.toolsPackLabel")}
                >
                  {entry.pack}
                </span>
              )}
              {(entry.inProfiles ?? []).map((profile) => {
                const labelKey = TOOL_PROFILE_LABEL_KEYS[profile];
                return (
                  <span
                    key={profile}
                    className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.neutral}`}
                  >
                    {labelKey ? t(labelKey) : profile}
                  </span>
                );
              })}
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded ${
                  visible ? TONE_CLASS.ok : TONE_CLASS.neutral
                }`}
              >
                {visible
                  ? t("settings.toolsStatusVisible")
                  : t("settings.toolsStatusHidden")}
              </span>
              {/* 2026-12-02：生成物里有名字但本进程未注册（flag / Provider 门控）⇒ 如实标注 */}
              {entry.runtimeLoaded === false && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.neutral}`}
                  title={t("settings.toolsNotLoadedHint")}
                >
                  {t("settings.toolsNotLoaded")}
                </span>
              )}
              {riskBadge !== null && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${
                    riskBadge === "high"
                      ? TONE_CLASS.danger
                      : riskBadge === "unknown"
                        ? TONE_CLASS.neutral
                        : TONE_CLASS.warn
                  }`}
                  title={
                    riskBadge === "per-action"
                      ? t("settings.toolsRiskPerActionHint")
                      : undefined
                  }
                >
                  {riskBadge === "high"
                    ? t("settings.toolsRiskHigh")
                    : riskBadge === "unknown"
                      ? t("settings.toolsRiskUnknown")
                      : riskBadge === "per-action"
                        ? t("settings.toolsRiskPerAction")
                        : t("settings.toolsRiskMedium")}
                </span>
              )}
            </div>
            {entry.description && (
              <p
                className={`text-[11px] mt-1 line-clamp-2 ${textMuted}`}
                title={toPlainSummary(entry.description)}
              >
                {toPlainSummary(entry.description)}
              </p>
            )}
            <div className="flex items-center gap-1.5 flex-wrap mt-1">
              {primaryReason && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${
                    TONE_CLASS[TOOL_VISIBILITY_REASON_TONES[primaryReason]]
                  }`}
                >
                  {t(TOOL_VISIBILITY_REASON_KEYS[primaryReason])}
                </span>
              )}
              {/* PR-4：影子工具的原因与处置方向（后端下发，前端只渲染） */}
              {isUnwired && entry.conditionalReason && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.warn}`}
                >
                  {t(SHADOW_REASON_KEYS[entry.conditionalReason])}
                </span>
              )}
              {isUnwired && entry.disposition && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.neutral}`}
                >
                  {t(SHADOW_DISPOSITION_KEYS[entry.disposition])}
                </span>
              )}
              {bypassIneffective && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded ${TONE_CLASS.warn}`}
                >
                  {t("settings.toolsOverrideIneffective")}
                </span>
              )}
            </div>
            {isUnwired && (
              <p className={`text-[11px] mt-1 ${textMuted}`}>
                {t("settings.toolsConditionalNote")}
              </p>
            )}
          </div>
          {/* PR-4：未接线组**不渲染三态开关**（无论怎么点都不会生效 ⇒ 假开关） */}
          {!isUnwired && renderStateButtons(entry)}
        </div>

        {pendingConfirm === entry.name && (
          <div
            className={`mt-2 p-2 rounded border ${rowBorder} ${
              isDark ? "bg-red-900/20" : "bg-red-50"
            }`}
          >
            <p className="text-xs font-medium">
              {t("settings.toolsRiskConfirmTitle", { name: entry.name })}
            </p>
            <p className={`text-[11px] mt-1 ${textMuted}`}>
              {t("settings.toolsRiskConfirmBody")}
            </p>
            <div className="flex gap-2 mt-2">
              <button
                type="button"
                className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600"
                onClick={() => setPendingConfirm(null)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="px-2 py-1 text-xs rounded bg-red-600 text-white"
                onClick={() => {
                  setPendingConfirm(null);
                  void commit(entry.name, "on");
                }}
              >
                {t("settings.toolsRiskConfirmOk")}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <ConfigSection
      title={t("settings.tools")}
      description={t("settings.toolsDesc")}
      isDark={isDark}
    >
      {/* C2（2026-11-21）：工具面档位（精简 9 / 标准 12–13 / 全量） */}
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <span className={`text-xs font-medium ${textMuted}`}>
          {t("settings.toolsSurface")}
        </span>
        <div
          className={`inline-flex rounded border ${rowBorder} overflow-hidden`}
        >
          {SURFACE_OPTIONS.map((opt) => {
            const active = opt.value === surface;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={saving || loading}
                aria-pressed={active}
                onClick={() => void commitSurface(opt.value)}
                className={`px-2 py-1 text-xs border-r last:border-r-0 ${rowBorder} ${
                  active
                    ? "bg-blue-600 text-white"
                    : isDark
                      ? "hover:bg-gray-800 text-gray-300"
                      : "hover:bg-gray-50 text-gray-600"
                } ${saving || loading ? "opacity-60 cursor-not-allowed" : ""}`}
              >
                {t(opt.labelKey)}
              </button>
            );
          })}
        </div>
      </div>
      <p className={`text-[11px] mb-3 ${textMuted}`}>
        {t("settings.toolsSurfaceDesc")}
      </p>

      {/* P2（2026-11-21）：分组视图切换（默认「按可见性」= 既有行为） */}
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        <span className={`text-xs font-medium ${textMuted}`}>
          {t("settings.toolsGrouping")}
        </span>
        <div
          className={`inline-flex rounded border ${rowBorder} overflow-hidden`}
        >
          {(
            [
              { value: "visibility", key: "settings.toolsGroupByVisibility" },
              { value: "pack", key: "settings.toolsGroupByPack" },
            ] as const
          ).map((opt) => {
            const active = groupMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => setGroupMode(opt.value)}
                className={`px-2 py-1 text-xs border-r last:border-r-0 ${rowBorder} ${
                  active
                    ? "bg-blue-600 text-white"
                    : isDark
                      ? "hover:bg-gray-800 text-gray-300"
                      : "hover:bg-gray-50 text-gray-600"
                }`}
              >
                {t(opt.key)}
              </button>
            );
          })}
        </div>
      </div>

      {/* issue #831：任务类型预览（只读面板，不改全局面/覆写） */}
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <label className={`text-xs font-medium ${textMuted}`}>
          {t("settings.toolsPreviewTaskType")}
        </label>
        <select
          value={previewTaskType}
          aria-label={t("settings.toolsPreviewTaskType")}
          disabled={loading || saving}
          onChange={(e) => void switchTaskTypePreview(e.target.value)}
          className={`px-2 py-1 text-xs rounded border ${rowBorder} bg-transparent`}
        >
          {TASK_TYPE_PREVIEW_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
        </select>
        <span className={`text-[11px] ${textMuted}`}>
          {t("settings.toolsPreviewTaskTypeDesc")}
        </span>
      </div>

      <div className="flex items-center gap-2 mb-3 flex-wrap">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("settings.toolsSearchPlaceholder")}
          aria-label={t("settings.toolsSearchPlaceholder")}
          className={`flex-1 min-w-[160px] px-2 py-1 text-sm rounded border ${rowBorder} bg-transparent`}
        />
        <select
          value={statusFilter}
          aria-label={t("settings.toolsFilterStatus")}
          onChange={(e) => setStatusFilter(e.target.value as ToolStatusFilter)}
          className={`px-2 py-1 text-xs rounded border ${rowBorder} bg-transparent`}
        >
          <option value="all">{t("settings.toolsFilterAll")}</option>
          <option value="visible">
            {t("settings.toolsFilterStatusVisible")}
          </option>
          <option value="hidden">
            {t("settings.toolsFilterStatusHidden")}
          </option>
          <option value="forced-on">
            {t("settings.toolsFilterStatusForcedOn")}
          </option>
          <option value="forced-off">
            {t("settings.toolsFilterStatusForcedOff")}
          </option>
          <option value="unwired">
            {t("settings.toolsFilterStatusUnwired")}
          </option>
          <option value="overridden">
            {t("settings.toolsFilterStatusOverridden")}
          </option>
        </select>
        <select
          value={riskFilter}
          aria-label={t("settings.toolsFilterRisk")}
          onChange={(e) => setRiskFilter(e.target.value as ToolRiskFilter)}
          className={`px-2 py-1 text-xs rounded border ${rowBorder} bg-transparent`}
        >
          <option value="all">{t("settings.toolsFilterAll")}</option>
          <option value="high">{t("settings.toolsFilterRiskHigh")}</option>
          <option value="write">{t("settings.toolsFilterRiskWrite")}</option>
          <option value="unknown">
            {t("settings.toolsFilterRiskUnknown")}
          </option>
          <option value="per-action">
            {t("settings.toolsFilterRiskPerAction")}
          </option>
        </select>
        <button
          type="button"
          onClick={() => setPendingReset(true)}
          disabled={saving || loading || !hasOverrides(overrides)}
          aria-label={t("settings.toolsResetOverrides")}
          className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-60"
        >
          {t("settings.toolsResetOverrides")}
        </button>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-60"
        >
          {t("settings.refreshStatus")}
        </button>
      </div>

      {pendingReset && (
        <div
          className={`mb-3 p-2 rounded border ${rowBorder} ${
            isDark ? "bg-red-900/20" : "bg-red-50"
          }`}
        >
          <p className="text-xs font-medium">
            {t("settings.toolsResetConfirm")}
          </p>
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600"
              onClick={() => setPendingReset(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              disabled={saving}
              className="px-2 py-1 text-xs rounded bg-red-600 text-white disabled:opacity-60"
              onClick={() => void resetAllOverrides()}
            >
              {t("settings.toolsResetConfirmOk")}
            </button>
          </div>
        </div>
      )}

      <p className={`text-[11px] mb-3 ${textMuted}`}>
        {t("settings.toolsSummary", {
          total: summary.total,
          visible: summary.visible,
          forcedOn: summary.forcedOn,
          conditional: summary.conditional,
        })}
        {" · "}
        {t("settings.toolsFilteredCount", {
          shown: visibleEntries.length,
          total: entries.length,
        })}
      </p>

      {loading && (
        <p className={`text-sm ${textMuted}`}>{t("settings.toolsLoading")}</p>
      )}
      {!loading && loadError && (
        <p className="text-sm text-red-600 dark:text-red-400">
          {t("settings.toolsLoadFailed")}
        </p>
      )}
      {!loading && !loadError && visibleEntries.length === 0 && (
        <p className={`text-sm ${textMuted}`}>{t("settings.toolsEmpty")}</p>
      )}

      {!loading &&
        !loadError &&
        groupMode === "visibility" &&
        GROUP_ORDER.map((group) => {
          const rows = grouped[group];
          if (rows.length === 0) return null;
          const isUnwiredGroup = group === "unwired";
          const searching = query.trim().length > 0;
          const defaultOpen =
            !isUnwiredGroup &&
            !(group === "hidden" && rows.length > GROUP_COLLAPSE_THRESHOLD);
          const expanded = searching
            ? true
            : (groupOpenOverrides[group] ?? defaultOpen);
          const collapsed = !expanded;
          return (
            <div key={group} className="mb-4">
              <h4 className={`text-xs font-semibold mb-1 ${textMuted}`}>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:underline"
                  aria-expanded={expanded}
                  onClick={() =>
                    setGroupOpenOverrides((prev) => ({
                      ...prev,
                      [group]: !expanded,
                    }))
                  }
                >
                  <span>{expanded ? "▾" : "▸"}</span>
                  {t(GROUP_TITLE_KEYS[group])} · {rows.length}
                </button>
              </h4>
              {collapsed ? (
                <p className={`text-[11px] ${textMuted}`}>
                  {isUnwiredGroup
                    ? t("settings.toolsUnwiredCollapsedHint")
                    : t("settings.toolsGroupCollapsedHint", {
                        count: rows.length,
                      })}
                </p>
              ) : (
                <div className={`rounded border ${rowBorder}`}>
                  {rows.map(renderRow)}
                </div>
              )}
            </div>
          );
        })}

      {!loading &&
        !loadError &&
        groupMode === "pack" &&
        packGroups.map((group) => (
          <div key={group.pack || "__none__"} className="mb-4">
            <h4 className={`text-xs font-semibold mb-1 ${textMuted}`}>
              {t("settings.toolsPackLabel")}:{" "}
              {group.pack || t("settings.toolsPackNone")} ·{" "}
              {group.entries.length}
            </h4>
            <div className={`rounded border ${rowBorder}`}>
              {group.entries.map(renderRow)}
            </div>
          </div>
        ))}

      {saveError && (
        <p className="text-xs text-red-600 dark:text-red-400 mt-2">
          {t("settings.toolsSaveFailed")}
        </p>
      )}
      {!saveError && refreshError && (
        <p className="text-xs text-amber-600 dark:text-amber-400 mt-2">
          {t("settings.toolsRefreshFailed")}
        </p>
      )}
      {!saveError && !refreshError && saved && (
        <p className="text-xs text-emerald-600 dark:text-emerald-400 mt-2">
          {t("settings.toolsSaved")}
        </p>
      )}
    </ConfigSection>
  );
}

export default ToolsPanel;
