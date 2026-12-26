/**
 * 新建定时任务弹窗（CronPage 拆分批 1，2026-11-18）
 *
 * 表单状态仍由父组件持有（提交与重置在父组件完成），本组件只负责渲染与受控更新。
 * 表单契约与初值见 `./cronForm`（单一真源）。
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import type { ScheduleMode } from "../../../types";
import { cronTemplates } from "../../../config/cronTemplates";
import type { AgentStrategyOption } from "../agentAdvanced/agentAdvancedSelectors";
import { DEFAULT_TIMEZONE } from "../../../constants/locale";
import { useConfigStore } from "../../../stores/configStore";
import type { CronFormState } from "./cronForm";
import { cronService } from "../../../services/backgroundTaskService";
import { handleClientError } from "../../../utils/handleError";

interface Props {
  form: CronFormState;
  setForm: Dispatch<SetStateAction<CronFormState>>;
  /** P2-1：可委派的 Agent 角色（空 = 仅纯模型） */
  agentOptions: AgentStrategyOption[];
  submitting: boolean;
  /** Phase 2-2：新建 / 编辑 */
  mode?: "create" | "edit";
  /** Task 2-2：提交冲突/错误提示（保留草稿） */
  errorMessage?: string | null;
  /** 点遮罩关闭（拆分前语义：只关闭，**不**重置表单） */
  onClose: () => void;
  /** 点「取消」（拆分前语义：关闭 **并** 重置表单） */
  onCancel: () => void;
  onSubmit: () => void;
}

export default function CronCreateModal({
  form,
  setForm,
  agentOptions,
  submitting,
  mode = "create",
  errorMessage,
  onClose,
  onCancel,
  onSubmit,
}: Props) {
  const { t } = useTranslation();
  const { config } = useConfigStore();
  const appTimezone =
    typeof config.timezone === "string" && config.timezone.trim()
      ? config.timezone.trim()
      : DEFAULT_TIMEZONE;
  const [previewNextRun, setPreviewNextRun] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  /** 构建调度表达式的可读预览 */
  const buildSchedulePreview = (): string => {
    if (form.scheduleMode === "cron" || form.scheduleMode === "rrule") {
      const expr = form.expression.trim();
      return expr || "—";
    }
    if (form.scheduleMode === "every") {
      const unitLabel =
        form.everyUnit === "minutes"
          ? t("cron.minutesUnit")
          : form.everyUnit === "hours"
            ? t("cron.hoursUnit")
            : t("cron.daysUnit");
      return t("cron.everyNTemplate", {
        value: form.everyValue,
        unit: unitLabel,
      });
    }
    // at mode
    const second =
      form.atSecond && form.atSecond !== "00" ? `:${form.atSecond}` : "";
    return `${form.atDate ? `${form.atDate} ` : ""}${form.atHour}:${form.atMinute}${second}`;
  };

  useEffect(() => {
    let cancelled = false;
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      cronService
        .previewSchedule({
          scheduleMode: form.scheduleMode,
          expression: form.expression.trim() || undefined,
          rrule:
            form.scheduleMode === "rrule"
              ? form.expression.trim() || undefined
              : undefined,
          everyValue: form.everyValue,
          everyUnit: form.everyUnit,
          atHour: form.atHour,
          atMinute: form.atMinute,
          atDate: form.atDate.trim() || undefined,
          atSecond: form.atSecond,
          time: form.time,
          weekdays: form.weekdays
            .split(",")
            .map((value) => Number(value.trim()))
            .filter((value) => Number.isInteger(value)),
          dayOfMonth: Number(form.dayOfMonth),
        })
        .then((res) => {
          if (cancelled) return;
          setPreviewNextRun(res?.nextRunAt ?? null);
          setPreviewError(null);
          setPreviewLoading(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setPreviewNextRun(null);
          setPreviewError(err instanceof Error ? err.message : String(err));
          setPreviewLoading(false);
          handleClientError(
            err,
            { module: "views:cron:CronCreateModal", action: "previewSchedule" },
            "warn",
          );
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    form.scheduleMode,
    form.expression,
    form.everyValue,
    form.everyUnit,
    form.atHour,
    form.atMinute,
    form.atDate,
    form.atSecond,
    form.time,
    form.weekdays,
    form.dayOfMonth,
  ]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-6">
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">
            {mode === "edit"
              ? t("cron.editTask", "编辑定时任务")
              : t("cron.newTask", "新建定时任务")}
          </h3>
          {errorMessage && (
            <div
              role="alert"
              className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300"
            >
              {errorMessage}
            </div>
          )}

          {/* 快速模板预设 */}
          <div className="mb-4">
            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-2">
              {t("cron.templates", "快速模板")}
            </label>
            <div className="grid grid-cols-2 gap-2">
              {cronTemplates.map((tmpl) => (
                <button
                  key={tmpl.id}
                  type="button"
                  onClick={() => {
                    setForm((prev) => ({
                      ...prev,
                      scheduleMode: tmpl.scheduleMode,
                      expression: tmpl.cronExpr ?? prev.expression,
                      everyValue: tmpl.everyValue ?? prev.everyValue,
                      everyUnit: tmpl.everyUnit ?? prev.everyUnit,
                      atHour: tmpl.atHour ?? prev.atHour,
                      atMinute: tmpl.atMinute ?? prev.atMinute,
                      silent: tmpl.silent ?? false,
                    }));
                  }}
                  className="px-3 py-2 text-left text-xs rounded-lg border border-gray-200 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 hover:bg-blue-50 dark:hover:bg-blue-900/20 hover:border-blue-400 transition-colors"
                >
                  <div className="font-medium text-gray-800 dark:text-gray-200">
                    {t(tmpl.labelKey)}
                  </div>
                  <div className="text-gray-400 mt-0.5">
                    {t(tmpl.descriptionKey)}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t("cron.taskName", "任务名称")} *
              </label>
              <input
                type="text"
                value={form.name}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, name: e.target.value }))
                }
                placeholder={t("cron.taskNamePlaceholder", "Enter task name")}
                className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100 placeholder-gray-400"
              />
            </div>

            {/* 执行内容 (prompt) - 定时任务要执行的具体指令 */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t("cron.promptLabel", "Execution Content")} *
              </label>
              <textarea
                value={form.prompt}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, prompt: e.target.value }))
                }
                placeholder={t(
                  "cron.promptPlaceholder",
                  'What should this job do? e.g. "Check system health and report status"',
                )}
                rows={3}
                className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100 placeholder-gray-400 resize-none"
              />
            </div>

            {/* P2-1：执行角色（留空 = 纯模型） */}
            <div>
              <label
                htmlFor="cron-agent"
                className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
              >
                {t("cron.agentMode", "执行 Agent")}
              </label>
              <select
                id="cron-agent"
                value={form.agentId}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, agentId: e.target.value }))
                }
                className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
              >
                <option value="">
                  {t("cron.agentModeDefault", "纯模型（默认）")}
                </option>
                {agentOptions.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <p className="text-xs text-gray-400 mt-1">
                {t(
                  "cron.agentModeDesc",
                  "选择后由该 Agent 角色执行（含其提示词与工具面）",
                )}
              </p>
            </div>

            {/* 调度模式选择 */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t("cron.scheduleMode", "Schedule Mode")}
              </label>
              <div className="flex gap-2">
                {(
                  [
                    {
                      value: "cron",
                      label: t("cron.scheduleCron", "Cron Expression"),
                    },
                    {
                      value: "every",
                      label: t("cron.scheduleEvery", "Interval"),
                    },
                    { value: "at", label: t("cron.scheduleAt", "At Time") },
                    {
                      value: "daily",
                      label: t("cron.scheduleDaily", "Daily"),
                    },
                    {
                      value: "weekly",
                      label: t("cron.scheduleWeekly", "Weekly"),
                    },
                    {
                      value: "monthly",
                      label: t("cron.scheduleMonthly", "Monthly"),
                    },
                    {
                      value: "rrule",
                      label: t("cron.scheduleRRule", "RRULE"),
                    },
                  ] as { value: ScheduleMode; label: string }[]
                ).map((opt) => (
                  <button
                    key={opt.value}
                    onClick={() =>
                      setForm((prev) => ({
                        ...prev,
                        scheduleMode: opt.value,
                      }))
                    }
                    className={`flex-1 px-3 py-2 text-sm rounded-lg border transition-colors ${
                      form.scheduleMode === opt.value
                        ? "bg-blue-50 dark:bg-blue-900/30 border-blue-500 text-blue-700 dark:text-blue-400 font-medium"
                        : "bg-gray-50 dark:bg-gray-700 border-gray-200 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-600"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Cron / RRULE 模式：文本输入 */}
            {(form.scheduleMode === "cron" ||
              form.scheduleMode === "rrule") && (
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {form.scheduleMode === "rrule"
                    ? t("cron.rrule", "RRULE")
                    : t("cron.expression", "Cron Expression")}
                </label>
                <input
                  type="text"
                  value={form.expression}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      expression: e.target.value,
                    }))
                  }
                  placeholder={
                    form.scheduleMode === "rrule"
                      ? t(
                          "cron.rrulePlaceholder",
                          "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0",
                        )
                      : t("cron.cronPlaceholder", "e.g. 0 8 * * *")
                  }
                  className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100 placeholder-gray-400 font-mono"
                />
                <p className="text-xs text-gray-400 mt-1">
                  {form.scheduleMode === "rrule"
                    ? t(
                        "cron.rruleFormat",
                        "RFC 5545 subset: DAILY / WEEKLY / MONTHLY",
                      )
                    : t(
                        "cron.cronFormat",
                        "Format: min hour day month weekday",
                      )}
                </p>
              </div>
            )}

            {/* Every 模式：数值 + 单位 */}
            {form.scheduleMode === "every" && (
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t("cron.intervalLabel", "Interval")}
                </label>
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={1}
                    value={form.everyValue}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        everyValue: Math.max(1, parseInt(e.target.value) || 1),
                      }))
                    }
                    className="w-24 px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
                  />
                  <select
                    value={form.everyUnit}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        everyUnit: e.target.value as
                          "minutes" | "hours" | "days",
                      }))
                    }
                    className="flex-1 px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
                  >
                    <option value="minutes">
                      {t("cron.minutesUnit", "Minutes")}
                    </option>
                    <option value="hours">
                      {t("cron.hoursUnit", "Hours")}
                    </option>
                    <option value="days">{t("cron.daysUnit", "Days")}</option>
                  </select>
                </div>
              </div>
            )}

            {/* At 模式：日期 + 时:分:秒 */}
            {form.scheduleMode === "at" && (
              <div className="space-y-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("cron.atDateLabel", "执行日期（可选）")}
                  </label>
                  <input
                    type="date"
                    aria-label={t("cron.atDateLabel", "执行日期（可选）")}
                    value={form.atDate}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        atDate: e.target.value,
                      }))
                    }
                    className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("cron.atTimeLabel", "执行时间")}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={23}
                      value={form.atHour}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          atHour: e.target.value.padStart(2, "0"),
                        }))
                      }
                      className="w-20 px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
                      placeholder={t("cron.hourPlaceholder")}
                    />
                    <span className="text-gray-500 dark:text-gray-400 font-bold">
                      :
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      value={form.atMinute}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          atMinute: e.target.value.padStart(2, "0"),
                        }))
                      }
                      className="w-20 px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
                      placeholder={t("cron.minutePlaceholder")}
                    />
                    <span className="text-gray-500 dark:text-gray-400 font-bold">
                      :
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      aria-label={t("cron.atSecondLabel", "秒")}
                      value={form.atSecond}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          atSecond: e.target.value.padStart(2, "0"),
                        }))
                      }
                      className="w-20 px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100"
                      placeholder={t("cron.atSecondLabel", "秒")}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* 引导式规则：每天 / 每周 / 每月 */}
            {(form.scheduleMode === "daily" ||
              form.scheduleMode === "weekly" ||
              form.scheduleMode === "monthly") && (
              <div className="space-y-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("cron.timeLabel", "时间 (HH:MM)")}
                  </label>
                  <input
                    type="time"
                    value={form.time}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, time: e.target.value }))
                    }
                    className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-gray-100"
                  />
                </div>
                {form.scheduleMode === "weekly" && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t(
                        "cron.weekdaysLabel",
                        "星期（1=周一 … 7=周日，逗号分隔）",
                      )}
                    </label>
                    <input
                      type="text"
                      value={form.weekdays}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          weekdays: e.target.value,
                        }))
                      }
                      placeholder="1,2,3,4,5"
                      className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-gray-100"
                    />
                  </div>
                )}
                {form.scheduleMode === "monthly" && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t("cron.dayOfMonthLabel", "每月日期（1-31）")}
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={31}
                      value={form.dayOfMonth}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          dayOfMonth: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-gray-100"
                    />
                  </div>
                )}
              </div>
            )}

            {/* 时区与执行目标 */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t("cron.timezoneLabel", "时区")}
                </label>
                <div className="w-full px-3 py-2 text-sm bg-gray-100 dark:bg-gray-700/50 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-700 dark:text-gray-300 flex items-center justify-between gap-2">
                  <span className="font-mono truncate">{appTimezone}</span>
                  <span className="shrink-0 text-[10px] text-gray-400 dark:text-gray-500">
                    {t("cron.timezoneFollowsApp", "跟随应用设置")}
                  </span>
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t("cron.targetLabel", "执行位置")}
                </label>
                <select
                  aria-label={t("cron.targetLabel", "执行位置")}
                  value={form.target}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      target: e.target.value as CronFormState["target"],
                    }))
                  }
                  className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-gray-100"
                >
                  <option value="new_once">
                    {t("cron.targetNewOnce", "首次新建会话并复用")}
                  </option>
                  <option value="new">
                    {t("cron.targetNew", "每次新建会话")}
                  </option>
                  <option value="session">
                    {t("cron.targetSession", "指定会话")}
                  </option>
                  <option value="lightweight">
                    {t("cron.targetLightweight", "轻量纯模型（单次模型调用）")}
                  </option>
                </select>
                {form.target === "session" && (
                  <input
                    type="text"
                    value={form.targetSessionId}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        targetSessionId: e.target.value,
                      }))
                    }
                    placeholder={t("cron.targetSessionPlaceholder", "会话 ID")}
                    className="mt-2 w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-gray-100"
                  />
                )}
                {form.target !== "session" && form.target !== "lightweight" && (
                  <input
                    type="text"
                    aria-label={t("cron.targetWorkspaceLabel", "目标工作区")}
                    value={form.targetWorkspacePath}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        targetWorkspacePath: e.target.value,
                      }))
                    }
                    placeholder={t(
                      "cron.targetWorkspacePlaceholder",
                      "工作区路径（可选）",
                    )}
                    className="mt-2 w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-gray-100"
                  />
                )}
              </div>
            </div>

            {/* 人类可读预览 */}
            <div className="p-2.5 bg-blue-50 dark:bg-blue-900/20 rounded-lg border border-blue-200 dark:border-blue-700">
              <span className="text-xs text-blue-500 dark:text-blue-400 font-medium">
                {t("cron.previewLabel", "Preview")}:{" "}
              </span>
              <span className="text-sm text-blue-700 dark:text-blue-300 font-mono">
                {buildSchedulePreview()}
              </span>
              <div className="mt-1 text-xs">
                {previewLoading && (
                  <span className="text-blue-500">
                    {t("cron.previewLoading", "计算中...")}
                  </span>
                )}
                {!previewLoading && previewError && (
                  <span className="text-red-600 dark:text-red-400">
                    {previewError}
                  </span>
                )}
                {!previewLoading && !previewError && previewNextRun && (
                  <span className="text-blue-700 dark:text-blue-300">
                    {t("cron.previewNextRun", "下次运行")}:{" "}
                    {new Date(previewNextRun).toLocaleString(undefined, {
                      timeZone: appTimezone,
                    })}{" "}
                    ({appTimezone})
                  </span>
                )}
              </div>
            </div>

            {/* 静默开关 */}
            <div className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
              <div>
                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                  {t("cron.silent", "Silent Mode")}
                </label>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                  {t("cron.silentDesc", "Skip notification on completion")}
                </p>
              </div>
              <button
                onClick={() =>
                  setForm((prev) => ({ ...prev, silent: !prev.silent }))
                }
                className={`relative w-10 h-5 rounded-full transition-colors ${
                  form.silent ? "bg-purple-500" : "bg-gray-300 dark:bg-gray-600"
                }`}
              >
                <span
                  className={`absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${
                    form.silent ? "translate-x-5" : "translate-x-0.5"
                  }`}
                />
              </button>
            </div>

            {/* 投递配置：当前仅实现 local / origin（announce/webhook 后端未实现，先隐藏） */}
            <div className="p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
              <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                {t("cron.deliveryConfig", "Delivery Config")}
              </label>
              <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                {t("cron.deliverLocal", "Local")}
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t("cron.description", "Description")}
              </label>
              <textarea
                value={form.description}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    description: e.target.value,
                  }))
                }
                placeholder={t(
                  "cron.descriptionPlaceholder",
                  "Enter description (optional)",
                )}
                rows={3}
                className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-gray-100 placeholder-gray-400 resize-none"
              />
            </div>
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="cron-enabled"
                checked={form.enabled}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, enabled: e.target.checked }))
                }
                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500"
              />
              <label
                htmlFor="cron-enabled"
                className="text-sm text-gray-700 dark:text-gray-300"
              >
                {t("cron.createAndEnable", "Create and enable")}
              </label>
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-6">
            <button
              onClick={onCancel}
              className="px-4 py-2 text-sm text-gray-700 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg"
            >
              {t("common.cancel", "Cancel")}
            </button>
            <button
              onClick={onSubmit}
              disabled={
                !form.name.trim() ||
                ((form.scheduleMode === "cron" ||
                  form.scheduleMode === "rrule") &&
                  !form.expression.trim()) ||
                submitting
              }
              className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting
                ? t("cron.creating", "Creating...")
                : mode === "edit"
                  ? t("cron.saveChanges", "保存修改")
                  : t("cron.create", "Create")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
