/**
 * 新建/编辑定时任务表单的契约与初值（CronPage 拆分批 1，2026-11-18；Phase 2-2 扩展编辑字段）
 *
 * 单独成文件的两个原因：
 * ① `react-refresh/only-export-components` —— 组件文件只应导出组件；
 * ② 初值 / 重置必须**单一真源**（拆分前 `CronPage` 里有两处相同字面量）。
 */
import type { ScheduleMode } from "../../../types";

/** 新建/编辑任务表单（与 `cronService.create/update` 的入参字段对齐） */
export interface CronFormState {
  name: string;
  expression: string;
  description: string;
  enabled: boolean;
  scheduleMode: ScheduleMode;
  silent: boolean;
  prompt: string;
  everyValue: number;
  everyUnit: "minutes" | "hours" | "days";
  atHour: string;
  atMinute: string;
  atDate: string;
  atSecond: string;
  deliver: string;
  deliverTo: string;
  /** P2-1：执行该任务的 Agent 角色（空串 = 纯模型） */
  agentId: string;
  model: string;
  timezone: string;
  /** Phase 2-2：引导式规则 / 目标 */
  time: string;
  weekdays: string;
  dayOfMonth: string;
  target: "new_once" | "new" | "session";
  targetSessionId: string;
  /** Task 2-2：new_once/new 目标的可选工作区路径 */
  targetWorkspacePath: string;
}

const RECENT_TIMEZONES_KEY = "liri.cron.recentTimezones";

export function getRecentCronTimezones(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RECENT_TIMEZONES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((zone): zone is string => typeof zone === "string")
          .slice(0, 5)
      : [];
  } catch {
    // @ignore-catch — 本地存储不可用或数据损坏时视为无最近时区
    return [];
  }
}

export function rememberCronTimezone(timezone: string): void {
  const value = timezone.trim();
  if (!value) return;
  try {
    if (typeof localStorage === "undefined") return;
    const next = [
      value,
      ...getRecentCronTimezones().filter((zone) => zone !== value),
    ].slice(0, 5);
    localStorage.setItem(RECENT_TIMEZONES_KEY, JSON.stringify(next));
  } catch {
    // @ignore-catch — 隐私模式/配额满时忽略最近时区记录
  }
}

/** 空白表单（初始值与取消后重置共用） */
export function createEmptyCronForm(): CronFormState {
  const systemTz =
    typeof Intl !== "undefined"
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : "";
  return {
    name: "",
    expression: "",
    description: "",
    enabled: true,
    scheduleMode: "cron",
    silent: false,
    prompt: "",
    everyValue: 30,
    everyUnit: "minutes",
    atHour: "14",
    atMinute: "00",
    atDate: "",
    atSecond: "00",
    deliver: "local",
    deliverTo: "",
    agentId: "",
    model: "",
    timezone: systemTz,
    time: "09:00",
    weekdays: "1,2,3,4,5",
    dayOfMonth: "1",
    target: "new_once",
    targetSessionId: "",
    targetWorkspacePath: "",
  };
}
