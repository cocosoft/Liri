import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("../services/monitorService", () => ({
  monitorService: {
    getSessions: vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: "sess-1",
          title: "Alpha Session",
          totalRequests: 2,
          totalTokens: 1000,
          totalCostUsd: 0.5,
          firstCallAt: "2026-12-26T10:00:00.000Z",
          lastCallAt: "2026-12-26T10:01:00.000Z",
          models: ["model-a"],
        },
      ],
      total: 1,
    }),
    getSessionDetail: vi.fn(),
  },
}));

import { monitorService } from "../services/monitorService";
import { SessionsTab } from "../components/views/logs/SessionsTab";

describe("SessionsTab 刷新与导出", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(monitorService.getSessions).mockResolvedValue({
      sessions: [
        {
          sessionId: "sess-1",
          title: "Alpha Session",
          totalRequests: 2,
          totalTokens: 1000,
          totalCostUsd: 0.5,
          firstCallAt: "2026-12-26T10:00:00.000Z",
          lastCallAt: "2026-12-26T10:01:00.000Z",
          models: ["model-a"],
        },
      ],
      total: 1,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("加载更多挂起期间搜索变更后分页按钮恢复可用", async () => {
    const getSessions = vi.mocked(monitorService.getSessions);
    getSessions.mockReset();
    let resolveLoadMore:
      | ((value: {
          sessions: Array<{
            sessionId: string;
            title: string;
            totalRequests: number;
            totalTokens: number;
            totalCostUsd: number;
            firstCallAt: string;
            lastCallAt: string;
            models: string[];
          }>;
          total: number;
        }) => void)
      | undefined;
    const pendingLoadMore = new Promise<{
      sessions: Array<{
        sessionId: string;
        title: string;
        totalRequests: number;
        totalTokens: number;
        totalCostUsd: number;
        firstCallAt: string;
        lastCallAt: string;
        models: string[];
      }>;
      total: number;
    }>((resolve) => {
      resolveLoadMore = resolve;
    });
    const makeSession = (sessionId: string, title: string) => ({
      sessionId,
      title,
      totalRequests: 1,
      totalTokens: 100,
      totalCostUsd: 0.1,
      firstCallAt: "2026-12-26T10:00:00.000Z",
      lastCallAt: "2026-12-26T10:00:00.000Z",
      models: ["model-a"],
    });
    getSessions
      .mockResolvedValueOnce({
        sessions: [makeSession("sess-1", "First Session")],
        total: 3,
      })
      .mockReturnValueOnce(pendingLoadMore)
      .mockResolvedValueOnce({
        sessions: [makeSession("sess-2", "Refreshed Session")],
        total: 3,
      });
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs?tab=sessions"]}>
        <SessionsTab isDark={false} />
      </MemoryRouter>,
    );

    try {
      await waitFor(() =>
        expect(screen.getByText("First Session")).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByRole("button", { name: "加载更多会话" }));
      await waitFor(() => expect(getSessions).toHaveBeenCalledTimes(2));

      const searchInput = screen.getByPlaceholderText(/搜索/);
      fireEvent.change(searchInput, { target: { value: "beta" } });
      fireEvent.keyDown(searchInput, { key: "Enter" });
      await waitFor(() =>
        expect(screen.getByText("Refreshed Session")).toBeInTheDocument(),
      );
      expect(getSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: "beta" }),
      );
      const loadMore = await screen.findByRole("button", {
        name: "加载更多会话",
      });
      expect(loadMore).toBeEnabled();

      resolveLoadMore?.({
        sessions: [makeSession("sess-3", "Stale Session")],
        total: 4,
      });
      await waitFor(() =>
        expect(screen.queryByText("Stale Session")).not.toBeInTheDocument(),
      );
      unmount();
    } finally {
      getSessions.mockReset();
    }
  });

  it("刷新按当前搜索重新请求，导出当前筛选 JSON 并清理资源", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    const createMock = vi.fn((_blob: Blob) => "blob:sessions");
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;
    HTMLAnchorElement.prototype.click = vi.fn();
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs?tab=sessions&sessionSearch=alpha"]}>
        <SessionsTab isDark={false} />
      </MemoryRouter>,
    );
    try {
      await waitFor(() =>
        expect(screen.getByText("Alpha Session")).toBeInTheDocument(),
      );
      const getSessions = vi.mocked(monitorService.getSessions);
      expect(getSessions).toHaveBeenCalledWith(
        expect.objectContaining({ search: "alpha" }),
      );

      const callsBeforeRefresh = getSessions.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() =>
        expect(getSessions.mock.calls.length).toBe(callsBeforeRefresh + 1),
      );

      fireEvent.click(screen.getByRole("button", { name: "导出 JSON" }));
      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
      const blob = createMock.mock.calls[0]?.[0];
      const payload = JSON.parse(await blob!.text()) as {
        exportedAt: string;
        filters: { search: string | null };
        total: number;
        truncated: boolean;
        sessions: Array<{ sessionId: string }>;
      };
      expect(payload.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(payload.filters).toEqual({ search: "alpha" });
      expect(payload.total).toBe(1);
      expect(payload.truncated).toBe(false);
      expect(payload.sessions[0]?.sessionId).toBe("sess-1");
      expect(getSessions).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 1000, offset: 0, search: "alpha" }),
      );
      expect(revokeMock).toHaveBeenCalledWith("blob:sessions");
      unmount();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });
});
