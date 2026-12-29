/**
 * CalendarAddDialog — 添加/编辑日程的模态弹窗
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import type { EventStatus } from "../../../types/office";

export interface CalendarAddFormData {
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  status?: EventStatus;
  priority?: number;
  tags?: string;
  /** 提醒分钟数；[] 表示不提醒（显式无提醒），undefined 保持后端默认 */
  reminderMinutes?: number[];
  /** 同步到消息中心待办 */
  syncToNotification?: boolean;
}

/** 提醒预设分钟数（含 1 天） */
const REMINDER_PRESETS = [5, 15, 30, 60, 1440] as const;
const DEFAULT_REMINDER_MINUTES = 15;

/** 归一化提醒分钟数：正整数去重排序；undefined → 默认 15 分钟 */
function normalizeReminderMinutes(minutes: number[] | undefined): number[] {
  if (minutes === undefined) return [DEFAULT_REMINDER_MINUTES];
  return Array.from(
    new Set(
      minutes
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0)
        .map((v) => Math.floor(v)),
    ),
  ).sort((a, b) => a - b);
}

interface CalendarAddDialogProps {
  open: boolean;
  onClose: () => void;
  /** 预填的默认日期（YYYY-MM-DD） */
  defaultDate?: string;
  /** 编辑模式下的现有数据 */
  initialData?: Partial<CalendarAddFormData>;
  /** 返回 false 表示保存失败：不关闭弹窗、保留用户输入 */
  onSave: (data: CalendarAddFormData) => Promise<boolean | void>;
}

export default function CalendarAddDialog({
  open,
  onClose,
  defaultDate,
  initialData,
  onSave,
}: CalendarAddDialogProps) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState(initialData?.summary ?? "");
  const [start, setStart] = useState(
    initialData?.start ?? (defaultDate ? `${defaultDate}T09:00` : ""),
  );
  const [end, setEnd] = useState(
    initialData?.end ?? (defaultDate ? `${defaultDate}T10:00` : ""),
  );
  const [description, setDescription] = useState(
    initialData?.description ?? "",
  );
  const [location, setLocation] = useState(initialData?.location ?? "");
  const [status, setStatus] = useState<EventStatus>(
    initialData?.status ?? "pending",
  );
  const [priority, setPriority] = useState(initialData?.priority ?? 3);
  const [tags, setTags] = useState(initialData?.tags ?? "");
  const initialReminderMinutes = normalizeReminderMinutes(
    initialData?.reminderMinutes,
  );
  const [selectedReminders, setSelectedReminders] = useState<number[]>(
    initialReminderMinutes,
  );
  const [customReminderInput, setCustomReminderInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [syncToNotification, setSyncToNotification] = useState(false);
  const reminderOptions = Array.from(
    new Set([
      ...REMINDER_PRESETS,
      ...(initialData?.reminderMinutes ?? []).filter(
        (value) => Number.isFinite(value) && value > 0,
      ),
    ]),
  ).sort((a, b) => a - b);

  // 重置表单
  const reset = () => {
    setSummary(initialData?.summary ?? "");
    setStart(initialData?.start ?? (defaultDate ? `${defaultDate}T09:00` : ""));
    setEnd(initialData?.end ?? (defaultDate ? `${defaultDate}T10:00` : ""));
    setDescription(initialData?.description ?? "");
    setLocation(initialData?.location ?? "");
    setStatus(initialData?.status ?? "pending");
    setPriority(initialData?.priority ?? 3);
    setTags(initialData?.tags ?? "");
    setSelectedReminders(initialReminderMinutes);
    setCustomReminderInput("");
    setFormError(null);
    setSyncToNotification(false);
  };

  const handleSave = async () => {
    const trimmedSummary = summary.trim();
    if (!trimmedSummary) return;
    if (!start) {
      setFormError(t("office.calInvalidTime", "请输入有效的时间"));
      return;
    }
    const startDate = new Date(start);
    const endDate = new Date(end || start);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      setFormError(t("office.calInvalidTime", "请输入有效的时间"));
      return;
    }
    if (end && endDate.getTime() < startDate.getTime()) {
      setFormError(t("office.calEndBeforeStart", "结束时间不能早于开始时间"));
      return;
    }
    setFormError(null);
    setSaving(true);
    try {
      const ok = await onSave({
        summary: trimmedSummary,
        start: new Date(start).toISOString(),
        end: end ? new Date(end).toISOString() : new Date(start).toISOString(),
        description: description || undefined,
        location: location || undefined,
        status,
        priority,
        tags: tags || undefined,
        reminderMinutes: normalizeReminderMinutes(selectedReminders),
        syncToNotification,
      });
      if (ok !== false) {
        onClose();
        reset();
      }
    } finally {
      setSaving(false);
    }
  };

  const priorityStars = [1, 2, 3, 4, 5];

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {initialData?.summary
              ? t("office.calEditEvent", "编辑日程")
              : t("office.calAdd", "添加日程")}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {/* 标题 */}
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("office.calLabelTitle", "标题 *")}
            </label>
            <input
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder={t("office.calSummaryPlaceholder", "日程标题")}
              autoFocus
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2.5 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
          </div>
          {/* 时间 */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
                {t("office.calLabelStart", "开始时间")}
              </label>
              <input
                aria-label={t("office.calLabelStart", "开始时间")}
                type="datetime-local"
                value={start}
                onChange={(e) => setStart(e.target.value)}
                className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
                {t("office.calLabelEnd", "结束时间")}
              </label>
              <input
                aria-label={t("office.calLabelEnd", "结束时间")}
                type="datetime-local"
                value={end}
                onChange={(e) => setEnd(e.target.value)}
                className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
            </div>
          </div>
          {/* 描述 */}
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("office.calLabelDesc", "描述")}
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("office.calDescPlaceholder", "描述（可选）")}
              rows={2}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2.5 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white resize-none"
            />
          </div>
          {/* 地点 */}
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("office.calLabelLocation", "地点")}
            </label>
            <input
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder={t("office.calLocationPlaceholder", "地点（可选）")}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2.5 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
          </div>
          {/* 状态 */}
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("office.calLabelStatus", "状态")}
            </label>
            <select
              aria-label={t("office.calLabelStatus", "状态")}
              value={status}
              onChange={(e) => setStatus(e.target.value as EventStatus)}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2.5 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            >
              <option value="pending">
                {t("office.calStatPending", "待办")}
              </option>
              <option value="in_progress">
                {t("office.calStatInProgress", "进行中")}
              </option>
              <option value="completed">
                {t("office.calStatCompleted", "已完成")}
              </option>
              <option value="cancelled">
                {t("office.calStatCancelled", "已取消")}
              </option>
              <option value="overdue">
                {t("office.calStatOverdue", "超时")}
              </option>
            </select>
          </div>
          {/* 优先级 */}
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("office.calLabelPriority", "优先级")}
            </label>
            <div className="flex gap-1">
              {priorityStars.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPriority(p)}
                  className={`text-lg leading-none transition-colors ${
                    p <= priority
                      ? "text-yellow-500"
                      : "text-gray-300 dark:text-gray-600"
                  }`}
                >
                  ★
                </button>
              ))}
            </div>
          </div>
          {/* 标签 */}
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("office.calLabelTags", "标签")}
            </label>
            <input
              value={tags}
              onChange={(e) => setTags(e.target.value)}
              placeholder={t(
                "office.calTagsPlaceholder",
                "标签，逗号分隔（可选）",
              )}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2.5 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
          </div>

          {/* 提醒：多选 + 自定义分钟数（#636） */}
          <div
            role="group"
            aria-label={t("office.calLabelReminder", "提醒")}
            className="space-y-1.5"
          >
            <div className="flex items-center justify-between">
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400">
                {t("office.calLabelReminder", "提醒")}
              </label>
              <button
                type="button"
                data-testid="calendar-reminder-none"
                onClick={() => setSelectedReminders([])}
                className={`text-[11px] px-2 py-0.5 rounded-full border transition-colors ${
                  selectedReminders.length === 0
                    ? "bg-blue-600 border-blue-600 text-white"
                    : "border-gray-300 text-gray-500 dark:border-gray-600 dark:text-gray-400"
                }`}
              >
                {t("office.calReminderNone", "不提醒")}
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {reminderOptions.map((minutes) => {
                const checked = selectedReminders.includes(minutes);
                return (
                  <label
                    key={minutes}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs cursor-pointer ${
                      checked
                        ? "border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                        : "border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      data-testid={`calendar-reminder-${minutes}`}
                      onChange={(e) => {
                        setSelectedReminders((prev) =>
                          e.target.checked
                            ? Array.from(new Set([...prev, minutes])).sort(
                                (a, b) => a - b,
                              )
                            : prev.filter((v) => v !== minutes),
                        );
                      }}
                      className="accent-blue-600"
                    />
                    {minutes === 1440
                      ? t("office.calReminderOneDay", "提前 1 天")
                      : t(
                          "office.calReminderMinutesBefore",
                          "提前 {{minutes}} 分钟",
                          { minutes },
                        )}
                  </label>
                );
              })}
            </div>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                step={1}
                value={customReminderInput}
                onChange={(e) => setCustomReminderInput(e.target.value)}
                aria-label={t("office.calReminderCustom", "自定义提醒分钟数")}
                placeholder={t("office.calReminderCustom", "自定义提醒分钟数")}
                data-testid="calendar-reminder-custom-input"
                className="flex-1 border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
              <button
                type="button"
                data-testid="calendar-reminder-custom-add"
                onClick={() => {
                  const value = Number(customReminderInput);
                  if (
                    !Number.isFinite(value) ||
                    value <= 0 ||
                    Math.floor(value) !== value
                  ) {
                    return;
                  }
                  setSelectedReminders((prev) =>
                    Array.from(new Set([...prev, value])).sort((a, b) => a - b),
                  );
                  setCustomReminderInput("");
                }}
                className="rounded-lg border border-gray-200 dark:border-gray-700 px-2 py-1 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
              >
                {t("office.calReminderAdd", "添加")}
              </button>
            </div>
          </div>

          {/* 同步到消息中心待办 */}
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={syncToNotification}
              onChange={(e) => setSyncToNotification(e.target.checked)}
              className="rounded border-gray-300 dark:border-gray-600 text-blue-600 focus:ring-blue-500"
            />
            <span className="text-sm text-gray-700 dark:text-gray-300">
              {t("office.calSyncToNotification", "同时添加到消息中心待办")}
            </span>
          </label>
          {formError && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400">
              {formError}
            </p>
          )}
        </div>
        <DialogFooter>
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-sm border border-gray-200 dark:border-gray-700 rounded-lg text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            {t("office.cancel", "取消")}
          </button>
          <button
            onClick={handleSave}
            disabled={saving || !summary.trim()}
            className="px-4 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
          >
            {saving
              ? t("office.calSaving", "保存中...")
              : t("office.calSave", "保存")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
