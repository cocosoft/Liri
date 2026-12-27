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

describe("RunLogsTab 条目复制", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
