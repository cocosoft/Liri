/**
 * #686：OfficeCalendarPage 搜索框（300ms 防抖/清空恢复/空态）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const officeServiceMock = vi.hoisted(() => ({
  getCalendarStatus: vi.fn(),
  getCalendarMerged: vi.fn(),
  updateCalendarEvent: vi.fn(),
  updateCalendarEventStatus: vi.fn(),
  addCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
}));

const searchParamsState = vi.hoisted(() => ({
  current: new URLSearchParams(),
}));

vi.mock("react-router-dom", () => ({
  useSearchParams: () => [searchParamsState.current, vi.fn()],
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("../../../../services/officeService", () => ({
  officeService: officeServiceMock,
}));
vi.mock("../../../../services/notificationService", () => ({
  notificationService: { create: vi.fn().mockResolvedValue({ ok: true }) },
}));
vi.mock("../../../../services/backgroundTaskService", () => ({
  cronService: {
    list: vi.fn().mockResolvedValue([]),
    toggle: vi.fn().mockResolvedValue({ ok: true }),
    runNow: vi.fn().mockResolvedValue({ ok: true }),
    delete: vi.fn().mockResolvedValue({ ok: true }),
  },
}));
vi.mock("../../../../hooks/useSessionContextSync", () => ({
  useSessionContextSync: () => ({ scheduleSave: vi.fn() }),
}));
vi.mock("../../../../stores/root-store", () => ({
  useRootStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ enterModule: vi.fn(), leaveModule: vi.fn() }),
}));
vi.mock("../../../../stores/configStore", () => ({
  useConfigStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ config: {} }),
}));
vi.mock("../officeDownload", () => ({
  downloadCalendarIcs: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("../CalendarAddDialog", () => ({
  default: () => null,
}));

import { useOfficeStore } from "../../../../stores/officeStore";
import type { MergedCalendarResponse } from "../../../../types/office";
import OfficeCalendarPage from "../OfficeCalendarPage";

const now = new Date();
const y = now.getFullYear();
const mm = String(now.getMonth() + 1).padStart(2, "0");
const day = `${y}-${mm}-10`;

function merged(): MergedCalendarResponse {
  return {
    data: {
      calendarEvents: [
        {
          id: "ev-budget",
          summary: "预算评审会",
          start: `${day}T09:00:00.000Z`,
          end: `${day}T10:00:00.000Z`,
          status: "pending",
        },
        {
          id: "ev-weekly",
          summary: "周报复盘",
          start: `${day}T11:00:00.000Z`,
          end: `${day}T12:00:00.000Z`,
          status: "pending",
        },
      ],
      cronEvents: [],
      aiSchedules: [],
    },
    errors: [],
    timestamp: new Date().toISOString(),
  };
}

beforeEach(() => {
  vi.useRealTimers();
  searchParamsState.current = new URLSearchParams();
  officeServiceMock.getCalendarStatus.mockReset();
  officeServiceMock.getCalendarMerged.mockReset();
  officeServiceMock.getCalendarStatus.mockResolvedValue({ ok: true });
  const data = merged();
  officeServiceMock.getCalendarMerged.mockResolvedValue({
    ok: true,
    data: { data },
  });
  useOfficeStore.setState({
    mergedCalendar: data,
    mergedErrors: [],
    visibleSources: { manual: true, cron: true, ai: true },
    statusFilter: "all",
    calendarLoading: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("#686 OfficeCalendarPage 搜索", () => {
  it("防抖 300ms 过滤当前视图，清空后恢复", async () => {
    render(<OfficeCalendarPage />);
    await waitFor(() =>
      expect(
        document.querySelector('[data-cal-event-id="ev-budget"]'),
      ).not.toBeNull(),
    );
    const input = screen.getByTestId("calendar-search-input");
    fireEvent.change(input, { target: { value: "周报" } });
    // 防抖未到时仍显示全部
    expect(
      document.querySelector('[data-cal-event-id="ev-budget"]'),
    ).not.toBeNull();
    await waitFor(
      () =>
        expect(
          document.querySelector('[data-cal-event-id="ev-budget"]'),
        ).toBeNull(),
      { timeout: 1500 },
    );
    expect(
      document.querySelector('[data-cal-event-id="ev-weekly"]'),
    ).not.toBeNull();

    fireEvent.click(screen.getByTestId("calendar-search-clear"));
    await waitFor(() =>
      expect(
        document.querySelector('[data-cal-event-id="ev-budget"]'),
      ).not.toBeNull(),
    );
  });

  it("无匹配时显示空态提示", async () => {
    render(<OfficeCalendarPage />);
    await waitFor(() =>
      expect(
        document.querySelector('[data-cal-event-id="ev-budget"]'),
      ).not.toBeNull(),
    );
    fireEvent.change(screen.getByTestId("calendar-search-input"), {
      target: { value: "不存在" },
    });
    await waitFor(
      () => expect(screen.getByTestId("calendar-search-empty")).toBeTruthy(),
      { timeout: 1500 },
    );
  });
});
