// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OfficeCalendarPage 拖拽改期 / 右键编辑日程 组件级回归测试。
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
  default: ({
    initialData,
    onSave,
    onClose,
  }: {
    open: boolean;
    onClose: () => void;
    initialData?: {
      summary?: string;
      start?: string;
      end?: string;
      description?: string;
      location?: string;
      status?: string;
      priority?: number;
      tags?: string;
    };
    onSave: (data: Record<string, unknown>) => Promise<void>;
  }) => (
    <div data-testid="calendar-dialog">
      <span data-testid="dlg-summary">{initialData?.summary ?? ""}</span>
      <span data-testid="dlg-start">{initialData?.start ?? ""}</span>
      <span data-testid="dlg-end">{initialData?.end ?? ""}</span>
      <span data-testid="dlg-desc">{initialData?.description ?? ""}</span>
      <span data-testid="dlg-location">{initialData?.location ?? ""}</span>
      <span data-testid="dlg-tags">{initialData?.tags ?? ""}</span>
      <span data-testid="dlg-priority">
        {String(initialData?.priority ?? "")}
      </span>
      <span data-testid="dlg-status">{initialData?.status ?? ""}</span>
      <button
        onClick={() =>
          void onSave({
            summary: `${initialData?.summary ?? ""} 改`,
            start: "2026-12-11T01:00:00.000Z",
            end: "2026-12-11T02:00:00.000Z",
            // 模拟对话框留空字段时传 undefined，页面应归一为空串
            description: undefined,
            location: undefined,
            status: "in_progress",
            priority: 4,
            tags: "t1, t2",
          })
        }
      >
        模拟保存
      </button>
      <button onClick={onClose}>模拟取消</button>
    </div>
  ),
}));

import { useOfficeStore } from "../../../../stores/officeStore";
import type {
  CalendarEventItem,
  MergedCalendarResponse,
} from "../../../../types/office";
import OfficeCalendarPage from "../OfficeCalendarPage";

const now = new Date();
const y = now.getFullYear();
const mm = String(now.getMonth() + 1).padStart(2, "0");
/** 当月 10 日 / 11 日（任意月份均存在） */
const D1 = `${y}-${mm}-10`;
const D2 = `${y}-${mm}-11`;

function makeEvent(
  overrides: Partial<CalendarEventItem> = {},
): CalendarEventItem {
  return {
    id: "ev-1",
    summary: "评审会",
    start: `${D1}T09:00:00.000Z`,
    end: `${D1}T10:00:00.000Z`,
    description: "旧描述",
    location: "会议室 A",
    status: "pending",
    priority: 2,
    tags: ["旧标签"],
    ...overrides,
  };
}

function makeMerged(events: CalendarEventItem[]): MergedCalendarResponse {
  return {
    data: { calendarEvents: events, cronEvents: [], aiSchedules: [] },
    errors: [],
    timestamp: new Date().toISOString(),
  };
}

function toDateTimeLocal(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function renderPage(events: CalendarEventItem[]) {
  const merged = makeMerged(events);
  officeServiceMock.getCalendarStatus.mockResolvedValue({ ok: true });
  officeServiceMock.getCalendarMerged.mockResolvedValue({
    ok: true,
    data: { data: merged },
  });
  useOfficeStore.setState({
    mergedCalendar: merged,
    mergedErrors: [],
    visibleSources: { manual: true, cron: true, ai: true },
    statusFilter: "all",
    calendarLoading: false,
  });
  render(<OfficeCalendarPage />);
  await waitFor(() =>
    expect(document.querySelector('[data-cal-event-id="ev-1"]')).not.toBeNull(),
  );
}

describe("OfficeCalendarPage 拖拽改期与右键编辑", () => {
  beforeEach(() => {
    searchParamsState.current = new URLSearchParams();
    officeServiceMock.updateCalendarEvent.mockReset();
    officeServiceMock.getCalendarStatus.mockReset();
    officeServiceMock.getCalendarMerged.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("拖拽手动日程到另一天：调用 updateCalendarEvent 平移日期并保持时间点，提示已移动", async () => {
    officeServiceMock.updateCalendarEvent.mockResolvedValue({ ok: true });
    await renderPage([makeEvent()]);

    const eventEl = document.querySelector('[data-cal-event-id="ev-1"]')!;
    const setData = vi.fn();
    fireEvent.dragStart(eventEl, {
      dataTransfer: { setData, effectAllowed: "" },
    });
    expect(setData).toHaveBeenCalledWith(
      "text/plain",
      JSON.stringify({ id: "ev-1", date: D1 }),
    );

    const targetCell = document.querySelector(`[data-cal-date="${D2}"]`)!;
    fireEvent.dragOver(targetCell, { dataTransfer: { dropEffect: "" } });
    expect(targetCell.className).toContain("bg-blue-100/70");

    const mergedCallsBefore =
      officeServiceMock.getCalendarMerged.mock.calls.length;
    fireEvent.drop(targetCell, {
      dataTransfer: {
        getData: () => JSON.stringify({ id: "ev-1", date: D1 }),
      },
    });

    await waitFor(() => {
      expect(officeServiceMock.updateCalendarEvent).toHaveBeenCalledWith(
        "ev-1",
        {
          start: `${D2}T09:00:00.000Z`,
          end: `${D2}T10:00:00.000Z`,
        },
      );
    });
    await waitFor(() => {
      expect(screen.getByText(`已移动到 ${D2}`)).toBeInTheDocument();
    });
    expect(officeServiceMock.getCalendarMerged.mock.calls.length).toBe(
      mergedCallsBefore + 1,
    );
  });

  it("拖拽改期失败：显示后端错误横幅且不弹成功提示", async () => {
    officeServiceMock.updateCalendarEvent.mockResolvedValue({
      ok: false,
      error: { message: "boom" },
    });
    await renderPage([makeEvent()]);

    const targetCell = document.querySelector(`[data-cal-date="${D2}"]`)!;
    fireEvent.drop(targetCell, {
      dataTransfer: {
        getData: () => JSON.stringify({ id: "ev-1", date: D1 }),
      },
    });

    await waitFor(() => {
      expect(screen.getByText("boom")).toBeInTheDocument();
    });
    expect(screen.queryByText(`已移动到 ${D2}`)).toBeNull();
  });

  it("聚合日历加载失败：展示后端错误信息而非静默空白", async () => {
    officeServiceMock.getCalendarStatus.mockResolvedValue({ ok: true });
    officeServiceMock.getCalendarMerged.mockResolvedValue({
      ok: false,
      error: { code: 500, message: "聚合失败" },
    });
    useOfficeStore.setState({
      mergedCalendar: null,
      mergedErrors: [],
      calendarLoading: false,
    });
    render(<OfficeCalendarPage />);

    await waitFor(() =>
      expect(screen.getByText("聚合失败")).toBeInTheDocument(),
    );
  });

  it("聚合日历加载失败且无 message：展示回退文案", async () => {
    officeServiceMock.getCalendarStatus.mockResolvedValue({ ok: true });
    officeServiceMock.getCalendarMerged.mockResolvedValue({
      ok: false,
      error: { code: 500 },
    });
    useOfficeStore.setState({
      mergedCalendar: null,
      mergedErrors: [],
      calendarLoading: false,
    });
    render(<OfficeCalendarPage />);

    await waitFor(() =>
      expect(screen.getByText("加载日历失败")).toBeInTheDocument(),
    );
  });

  it("date 深链：切换到目标日期所在月份", async () => {
    const target = new Date(now.getFullYear(), now.getMonth() + 2, 15);
    const p = (n: number) => String(n).padStart(2, "0");
    const targetDate = `${target.getFullYear()}-${p(target.getMonth() + 1)}-${p(target.getDate())}`;
    searchParamsState.current = new URLSearchParams(`date=${targetDate}`);

    officeServiceMock.getCalendarStatus.mockResolvedValue({ ok: true });
    officeServiceMock.getCalendarMerged.mockResolvedValue({
      ok: true,
      data: { data: makeMerged([]) },
    });
    useOfficeStore.setState({
      mergedCalendar: makeMerged([]),
      mergedErrors: [],
      visibleSources: { manual: true, cron: true, ai: true },
      statusFilter: "all",
      calendarLoading: false,
    });
    render(<OfficeCalendarPage />);

    await waitFor(() =>
      expect(
        document.querySelector(`[data-cal-date="${targetDate}"]`),
      ).not.toBeNull(),
    );
  });

  it("快速切换月份：旧请求晚返回不覆盖当前视图", async () => {
    officeServiceMock.getCalendarStatus.mockResolvedValue({ ok: true });
    const next = new Date(now.getFullYear(), now.getMonth() + 1, 10);
    const p = (n: number) => String(n).padStart(2, "0");
    const nextDate = `${next.getFullYear()}-${p(next.getMonth() + 1)}-${p(next.getDate())}`;
    const nextEvent = makeEvent({
      id: "ev-2",
      summary: "下月日程",
      start: `${nextDate}T09:00:00.000Z`,
      end: `${nextDate}T10:00:00.000Z`,
    });
    let resolveOld!: (value: unknown) => void;
    const oldPromise = new Promise((resolve) => {
      resolveOld = resolve;
    });
    officeServiceMock.getCalendarMerged
      .mockImplementationOnce(() => oldPromise)
      .mockResolvedValueOnce({
        ok: true,
        data: { data: makeMerged([nextEvent]) },
      });
    useOfficeStore.setState({
      mergedCalendar: null,
      mergedErrors: [],
      visibleSources: { manual: true, cron: true, ai: true },
      statusFilter: "all",
      calendarLoading: false,
    });
    render(<OfficeCalendarPage />);

    await waitFor(() =>
      expect(officeServiceMock.getCalendarMerged).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByRole("button", { name: /下月/ }));
    await waitFor(() =>
      expect(
        useOfficeStore.getState().mergedCalendar?.data.calendarEvents?.[0]?.id,
      ).toBe("ev-2"),
    );

    resolveOld({ ok: true, data: { data: makeMerged([makeEvent()]) } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(
      useOfficeStore.getState().mergedCalendar?.data.calendarEvents?.[0]?.id,
    ).toBe("ev-2");
  });

  it("切换月份后加载失败：清除旧范围事件并展示错误", async () => {
    await renderPage([makeEvent()]);
    officeServiceMock.getCalendarMerged.mockResolvedValue({
      ok: false,
      error: { code: 500, message: "聚合失败" },
    });

    fireEvent.click(screen.getByRole("button", { name: /下月/ }));

    await waitFor(() =>
      expect(screen.getByText("聚合失败")).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(useOfficeStore.getState().mergedCalendar).toBeNull(),
    );
    expect(useOfficeStore.getState().calendarEvents).toEqual([]);
    expect(document.querySelector('[data-cal-event-id="ev-1"]')).toBeNull();
  });

  it("右键编辑日程：按完整事件预填弹窗，保存时清空字段传空串并解析标签", async () => {
    officeServiceMock.updateCalendarEvent.mockResolvedValue({ ok: true });
    const event = makeEvent();
    await renderPage([event]);

    const eventEl = document.querySelector('[data-cal-event-id="ev-1"]')!;
    fireEvent.contextMenu(eventEl, { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByRole("button", { name: /编辑日程/ }));

    expect(screen.getByTestId("dlg-summary")).toHaveTextContent("评审会");
    expect(screen.getByTestId("dlg-start")).toHaveTextContent(
      toDateTimeLocal(event.start),
    );
    expect(screen.getByTestId("dlg-end")).toHaveTextContent(
      toDateTimeLocal(event.end),
    );
    expect(screen.getByTestId("dlg-desc")).toHaveTextContent("旧描述");
    expect(screen.getByTestId("dlg-location")).toHaveTextContent("会议室 A");
    expect(screen.getByTestId("dlg-tags")).toHaveTextContent("旧标签");
    expect(screen.getByTestId("dlg-priority")).toHaveTextContent("2");
    expect(screen.getByTestId("dlg-status")).toHaveTextContent("pending");

    const mergedCallsBefore =
      officeServiceMock.getCalendarMerged.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "模拟保存" }));

    await waitFor(() => {
      expect(officeServiceMock.updateCalendarEvent).toHaveBeenCalledWith(
        "ev-1",
        {
          summary: "评审会 改",
          start: "2026-12-11T01:00:00.000Z",
          end: "2026-12-11T02:00:00.000Z",
          description: "",
          location: "",
          status: "in_progress",
          priority: 4,
          tags: ["t1", "t2"],
          allDay: false,
          recurrence: "",
        },
      );
    });
    await waitFor(() => {
      expect(officeServiceMock.getCalendarMerged.mock.calls.length).toBe(
        mergedCallsBefore + 1,
      );
    });
  });
});
