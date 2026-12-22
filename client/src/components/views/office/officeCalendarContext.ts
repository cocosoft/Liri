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

export function formatLocalDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 把 UTC ISO 时间转换为本地日期（YYYY-MM-DD）；非法输入回退原字符串前 10 位 */
export function localDateOf(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : formatLocalDate(d);
}

/** 把 UTC ISO 时间转换为本地时间（HH:mm）；非法输入回退原字符串 11-16 位 */
export function localTimeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 计算某视图查询后端聚合日历的日期范围（本地日期字符串 YYYY-MM-DD）。
 * 月/日视图按「上月 1 日 ~ 下下月 1 日」取缓冲区；年视图取整年；周视图取偏移周 [周一, 下周一)。
 */
export function getCalendarViewRange(params: {
  viewMode: CalendarSnapshotViewMode;
  viewYear: number;
  viewMonth: number;
  weekOffset: number;
  now?: Date;
}): { start: string; end: string } {
  const { viewMode, viewYear, viewMonth, weekOffset } = params;
  const now = params.now ?? new Date();
  let start: Date;
  let end: Date;
  if (viewMode === "year") {
    start = new Date(viewYear, 0, 1);
    end = new Date(viewYear + 1, 0, 1);
  } else if (viewMode === "week") {
    start = currentMonday(now);
    start.setDate(start.getDate() + weekOffset * 7);
    end = new Date(start);
    end.setDate(start.getDate() + 7);
  } else {
    start = new Date(viewYear, viewMonth - 1, 1);
    end = new Date(viewYear, viewMonth + 2, 1);
  }
  return { start: formatLocalDate(start), end: formatLocalDate(end) };
}

/**
 * 拖拽改期：把事件平移到目标本地日期（保持本地时间点与持续时长）。
 * targetDate 为本地日期 YYYY-MM-DD。
 */
export function shiftEventRangeToDate(
  startIso: string,
  endIso: string,
  targetDate: string,
): { start: string; end: string } | null {
  const start = new Date(startIso);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(targetDate);
  if (Number.isNaN(start.getTime()) || !match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const newStart = new Date(
    year,
    month - 1,
    day,
    start.getHours(),
    start.getMinutes(),
    start.getSeconds(),
    start.getMilliseconds(),
  );
  if (Number.isNaN(newStart.getTime())) return null;
  const end = new Date(endIso);
  const originalEnd = Number.isNaN(end.getTime())
    ? start.getTime() + 3_600_000
    : end.getTime();
  const duration = originalEnd - start.getTime();
  return {
    start: newStart.toISOString(),
    end: new Date(newStart.getTime() + duration).toISOString(),
  };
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
