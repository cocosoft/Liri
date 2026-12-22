import { describe, it, expect } from "vitest";
import {
  buildCalendarViewSnapshot,
  parseCalendarViewSnapshot,
  getCalendarViewRange,
  localDateOf,
  localTimeOf,
  shiftEventRangeToDate,
} from "../officeCalendarContext";

// 2026-12-22 周二
const NOW = new Date(2026, 11, 22, 10, 30);

describe("officeCalendarContext 快照", () => {
  it("月视图使用本地月首日（不因时区偏移）并可从上下文恢复", () => {
    const snap = buildCalendarViewSnapshot({
      viewMode: "month",
      viewYear: 2026,
      viewMonth: 11,
      weekOffset: 0,
      now: NOW,
    });
    expect(snap).toEqual({
      view: "month",
      dateRange: { start: "2026-12-01", end: "2027-01-01" },
    });
    expect(parseCalendarViewSnapshot(snap, NOW)).toEqual({
      view: "month",
      viewYear: 2026,
      viewMonth: 11,
    });
  });

  it("年视图按既有 dateRange 规则保存为月视图并可恢复年月", () => {
    const snap = buildCalendarViewSnapshot({
      viewMode: "year",
      viewYear: 2026,
      viewMonth: 5,
      weekOffset: 0,
      now: NOW,
    });
    expect(snap.view).toBe("month");
    expect(parseCalendarViewSnapshot(snap, NOW)).toEqual({
      view: "month",
      viewYear: 2026,
      viewMonth: 5,
    });
  });

  it("周视图偏移可往返恢复", () => {
    for (const offset of [-2, 0, 1]) {
      const snap = buildCalendarViewSnapshot({
        viewMode: "week",
        viewYear: 2026,
        viewMonth: 11,
        weekOffset: offset,
        now: NOW,
      });
      expect(snap.view).toBe("week");
      const parsed = parseCalendarViewSnapshot(snap, NOW);
      expect(parsed).toEqual({ view: "week", weekOffset: offset });
    }
  });

  it("非法/缺失 dateRange 只恢复 view，不产生脏年月", () => {
    expect(
      parseCalendarViewSnapshot({ view: "month", dateRange: { start: "bad", end: "" } }, NOW),
    ).toEqual({ view: "month" });
    expect(parseCalendarViewSnapshot({ view: "week" }, NOW)).toEqual({
      view: "week",
    });
  });
});

describe("officeCalendarContext 本地时区显示与查询范围", () => {
  it("UTC ISO 时间按本地时区转日期/时间（凌晨事件不落到前一天）", () => {
    const local = new Date(2026, 11, 10, 1, 30);
    const iso = local.toISOString();
    expect(localDateOf(iso)).toBe("2026-12-10");
    expect(localTimeOf(iso)).toBe("01:30");
  });

  it("查询范围使用本地日期（月视图缓冲/年视图/周视图偏移）", () => {
    expect(
      getCalendarViewRange({
        viewMode: "month",
        viewYear: 2026,
        viewMonth: 11,
        weekOffset: 0,
        now: NOW,
      }),
    ).toEqual({ start: "2026-11-01", end: "2027-02-01" });
    expect(
      getCalendarViewRange({
        viewMode: "year",
        viewYear: 2026,
        viewMonth: 11,
        weekOffset: 0,
        now: NOW,
      }),
    ).toEqual({ start: "2026-01-01", end: "2027-01-01" });
    expect(
      getCalendarViewRange({
        viewMode: "week",
        viewYear: 2026,
        viewMonth: 11,
        weekOffset: 0,
        now: NOW,
      }),
    ).toEqual({ start: "2026-12-21", end: "2026-12-28" });
    expect(
      getCalendarViewRange({
        viewMode: "week",
        viewYear: 2026,
        viewMonth: 11,
        weekOffset: 1,
        now: NOW,
      }),
    ).toEqual({ start: "2026-12-28", end: "2027-01-04" });
  });

  it("改期平移保持本地时间点与持续时长", () => {
    const start = new Date(2026, 11, 10, 1, 30);
    const end = new Date(2026, 11, 10, 2, 45);
    expect(
      shiftEventRangeToDate(start.toISOString(), end.toISOString(), "2026-12-12"),
    ).toEqual({
      start: new Date(2026, 11, 12, 1, 30).toISOString(),
      end: new Date(2026, 11, 12, 2, 45).toISOString(),
    });
    expect(shiftEventRangeToDate("bad", end.toISOString(), "2026-12-12")).toBeNull();
    expect(shiftEventRangeToDate(start.toISOString(), end.toISOString(), "bad")).toBeNull();
  });
});
