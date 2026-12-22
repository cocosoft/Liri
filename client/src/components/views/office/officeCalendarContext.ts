/**
 * 日历视图上下文（SessionContext）的保存/恢复快照工具。
 * 使用本地日期字符串（YYYY-MM-DD）而非 UTC ISO 截断，避免时区导致月份偏移。
 */

export type CalendarSnapshotViewMode = "month" | "week" | "year" | "day";

export interface CalendarViewSnapshot {
  view: "month" | "week";
  dateRange: { start: string; end: string };
}

export interface ParsedCalendarView {
  view?: "month" | "week";
  /** 月视图年 */
  viewYear?: number;
  /** 月视图月（0-based） */
  viewMonth?: number;
  /** 周视图相对当前周的偏移 */
  weekOffset?: number;
}

function formatLocalDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 计算当前周的周一（本地 00:00） */
function currentMonday(now: Date): Date {
  const monday = new Date(now);
  const dow = now.getDay();
  monday.setDate(now.getDate() - dow + (dow === 0 ? -6 : 1));
  monday.setHours(0, 0, 0, 0);
  return monday;
}

/** 把当前视图状态序列化为可持久化的上下文片段 */
export function buildCalendarViewSnapshot(params: {
  viewMode: CalendarSnapshotViewMode;
  viewYear: number;
  viewMonth: number;
  weekOffset: number;
  now?: Date;
}): CalendarViewSnapshot {
  const { viewMode, viewYear, viewMonth, weekOffset } = params;
  const now = params.now ?? new Date();
  if (viewMode === "week") {
    const monday = currentMonday(now);
    monday.setDate(monday.getDate() + weekOffset * 7);
    const end = new Date(monday);
    end.setDate(monday.getDate() + 7);
    return {
      view: "week",
      dateRange: { start: formatLocalDate(monday), end: formatLocalDate(end) },
    };
  }
  // month / year / day 均按「月视图」保存（年视图沿用既有 month 口径）
  return {
    view: "month",
    dateRange: {
      start: formatLocalDate(new Date(viewYear, viewMonth, 1)),
      end: formatLocalDate(new Date(viewYear, viewMonth + 1, 1)),
    },
  };
}

/** 从持久化上下文解析出恢复所需的视图状态 */
export function parseCalendarViewSnapshot(
  ctx: {
    view?: "month" | "week" | "day";
    dateRange?: { start: string; end: string };
  },
  now: Date = new Date(),
): ParsedCalendarView {
  const result: ParsedCalendarView = {};
  if (ctx.view === "month" || ctx.view === "week") result.view = ctx.view;
  const start = ctx.dateRange?.start;
  if (!start) return result;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start);
  if (!match) return result;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return result;

  if (ctx.view === "week") {
    const monday = currentMonday(now);
    const diffDays = Math.round(
      (date.getTime() - monday.getTime()) / 86_400_000,
    );
    if (diffDays % 7 === 0) result.weekOffset = diffDays / 7;
    return result;
  }
  result.viewYear = year;
  result.viewMonth = month - 1;
  return result;
}
