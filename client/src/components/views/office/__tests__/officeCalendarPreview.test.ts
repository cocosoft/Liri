import { describe, expect, it } from "vitest";
import type { CalendarEventItem } from "../../../../types/office";
import { pickUpcomingCalendarEvents } from "../officeCalendarPreview";

function ev(
  id: string,
  start: string,
  end: string,
  status: CalendarEventItem["status"] = "pending",
): CalendarEventItem {
  return {
    id,
    summary: id,
    start,
    end,
    status,
  };
}

describe("办公首页日历摘要筛选", () => {
  it("过滤历史/已完成/取消事件，按开始时间升序取最近 3 条", () => {
    const now = Date.parse("2026-12-27T00:00:00Z");
    const events = [
      ev("past", "2026-01-01T09:00:00Z", "2026-01-01T10:00:00Z"),
      ev("done", "2027-01-01T09:00:00Z", "2027-01-01T10:00:00Z", "completed"),
      ev("cancel", "2027-01-02T09:00:00Z", "2027-01-02T10:00:00Z", "cancelled"),
      ev("festival3", "2027-01-05T09:00:00Z", "2027-01-05T10:00:00Z"),
      ev("festival1", "2027-01-01T09:00:00Z", "2027-01-01T10:00:00Z"),
      ev("ongoing", "2026-12-26T09:00:00Z", "2027-01-05T10:00:00Z"),
      ev("festival2", "2027-01-03T09:00:00Z", "2027-01-03T10:00:00Z"),
    ];

    expect(
      pickUpcomingCalendarEvents(events, now, 3).map((item) => item.id),
    ).toEqual(["ongoing", "festival1", "festival2"]);
  });

  it("非法时间事件被忽略", () => {
    const now = Date.parse("2026-12-27T00:00:00Z");
    const events = [
      ev("bad", "not-a-date", "not-a-date"),
      ev("ok", "2027-01-01T09:00:00Z", "2027-01-01T10:00:00Z"),
    ];
    expect(
      pickUpcomingCalendarEvents(events, now).map((item) => item.id),
    ).toEqual(["ok"]);
  });
});
