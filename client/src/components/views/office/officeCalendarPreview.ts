import type { CalendarEventItem } from "../../../types/office";

/**
 * 办公首页摘要栏：仅保留尚未结束且非终态的日程，按开始时间升序取最近的 limit 条。
 * 忽略时间非法的事件。
 */
export function pickUpcomingCalendarEvents(
  events: CalendarEventItem[],
  nowMs: number = Date.now(),
  limit: number = 3,
): CalendarEventItem[] {
  return events
    .filter((ev) => {
      if (ev.status === "completed" || ev.status === "cancelled") return false;
      const startMs = new Date(ev.start ?? "").getTime();
      const endMs = new Date(ev.end || ev.start || "").getTime();
      const referenceMs = Number.isFinite(endMs) ? endMs : startMs;
      return Number.isFinite(referenceMs) && referenceMs >= nowMs;
    })
    .sort(
      (a, b) =>
        new Date(a.start ?? "").getTime() - new Date(b.start ?? "").getTime(),
    )
    .slice(0, Math.max(0, limit));
}
