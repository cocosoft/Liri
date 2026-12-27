import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("../services/monitorService", () => ({
  monitorService: {
    getRunLogs: vi.fn().mockResolvedValue({
      date: "2026-12-26",
      entries: [
        {
          runId: "run-1",
          sessionId: "sess-1",
          type: "step",
          prompt: "run prompt",
          startedAt: "2026-12-26T10:00:00.000Z",
        },
      ],
      total: 1,
      offset: 0,
      limit: 50,
      hasMore: false,
    }),
  },
}));

import { RunLogsTab } from "../components/views/logs/RunLogsTab";
import { formatDateKeyInTimeZone } from "../utils/format";

describe("RunLogsTab 条目复制", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("导出当前筛选的运行日志 JSON 并清理下载资源", async () => {
    const { monitorService } = await import("../services/monitorService");
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    const createMock = vi.fn((_blob: Blob) => "blob:runlogs");
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;
    HTMLAnchorElement.prototype.click = vi.fn();
    const { unmount } = render(
      <MemoryRouter
        initialEntries={[
          "/logs?tab=runlogs&runDate=2026-12-26&runSession=sess-1",
        ]}
      >
        <RunLogsTab isDark={false} appTimeZone="Asia/Shanghai" />
      </MemoryRouter>,
    );
    try {
      await waitFor(() =>
        expect(screen.getByText("run prompt")).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByRole("button", { name: "导出 JSON" }));
      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
      const blob = createMock.mock.calls[0]?.[0];
      const payload = JSON.parse(await blob!.text()) as {
        exportedAt: string;
        filters: { date: string; sessionId: string | null };
        total: number;
        truncated: boolean;
        entries: Array<{ runId: string }>;
      };
      expect(payload.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(payload.filters).toEqual({
        date: "2026-12-26",
        sessionId: "sess-1",
      });
      expect(payload.total).toBe(1);
      expect(payload.truncated).toBe(false);
      expect(payload.entries[0]?.runId).toBe("run-1");
      expect(revokeMock).toHaveBeenCalledWith("blob:runlogs");
      expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledWith(
        expect.objectContaining({
          date: "2026-12-26",
          sessionId: "sess-1",
          limit: 1000,
          offset: 0,
        }),
      );
      unmount();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });

  it("非法 runDate 深链回退默认应用时区日期", async () => {
    const { monitorService } = await import("../services/monitorService");
    const expectedDate = formatDateKeyInTimeZone(new Date(), "Asia/Shanghai");
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs&runDate=bad-date"]}>
        <RunLogsTab isDark={false} appTimeZone="Asia/Shanghai" />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledWith(
        expect.objectContaining({ date: expectedDate }),
      ),
    );
    expect(document.querySelector('input[type="date"]')).toHaveValue(
      expectedDate,
    );
    unmount();
  });

  it("同 runId 多条 trace 的复制反馈互相隔离", async () => {
    const { monitorService } = await import("../services/monitorService");
    vi.mocked(monitorService.getRunLogs).mockResolvedValueOnce({
      date: "2026-12-26",
      entries: [
        {
          runId: "run-shared",
          sessionId: "sess-1",
          type: "step",
          prompt: "first trace",
          startedAt: "2026-12-26T10:00:00.000Z",
        },
        {
          runId: "run-shared",
          sessionId: "sess-1",
          type: "tool",
          prompt: "second trace",
          startedAt: "2026-12-26T10:00:01.000Z",
        },
      ],
      total: 2,
      offset: 0,
      limit: 50,
      hasMore: false,
    });
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExec = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => true),
      configurable: true,
    });
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs&runDate=2026-12-26"]}>
        <RunLogsTab isDark={false} appTimeZone="Asia/Shanghai" />
      </MemoryRouter>,
    );
    try {
      await waitFor(() =>
        expect(screen.getByText("first trace")).toBeInTheDocument(),
      );
      expect(screen.getByText("second trace")).toBeInTheDocument();
      const copyButtons = screen.getAllByRole("button", { name: "复制" });
      expect(copyButtons).toHaveLength(2);
      fireEvent.click(copyButtons[0]!);
      expect(
        await screen.findByRole("button", { name: "已复制" }),
      ).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: "已复制" })).toHaveLength(1);
      expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    } finally {
      unmount();
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
      if (originalExec) {
        Object.defineProperty(document, "execCommand", originalExec);
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it("复制条目 JSON 并显示成功反馈", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExec = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => true),
      configurable: true,
    });
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs&runDate=2026-12-26"]}>
        <RunLogsTab isDark={false} appTimeZone="Asia/Shanghai" />
      </MemoryRouter>,
    );
    try {
      await waitFor(() =>
        expect(screen.getByText("run prompt")).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      expect(
        await screen.findByRole("button", { name: "已复制" }),
      ).toBeInTheDocument();
    } finally {
      unmount();
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
      if (originalExec) {
        Object.defineProperty(document, "execCommand", originalExec);
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });
});
