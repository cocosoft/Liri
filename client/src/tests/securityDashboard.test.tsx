import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
}));

vi.mock("../services/securityService", () => ({
  securityService: {
    getDashboard: vi.fn(),
    getAuditLogs: vi.fn(),
    getAuditLogsPage: vi.fn(),
  },
}));

import { securityService } from "../services/securityService";
import SecurityDashboard from "../components/views/SecurityDashboard";

function renderSecurity(initialEntry = "/logs") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SecurityDashboard />
    </MemoryRouter>,
  );
}

function dashboardData(auditEventCount = 1) {
  const hasEvents = auditEventCount > 0;
  const riskDistribution: Record<string, number> = hasEvents ? { low: 1 } : {};
  const decisionDistribution: Record<string, number> = hasEvents
    ? { auto_allowed: 1 }
    : {};
  return {
    totalRules: 2,
    activePolicies: hasEvents ? 1 : 0,
    auditEventCount,
    recentEvents: hasEvents
      ? [
          {
            id: "evt-1",
            timestamp: "2026-12-26T10:00:00.000Z",
            decision: "auto_allowed",
            riskLevel: "low",
            truncatedResult: "ls",
            behavior: "allow",
          },
        ]
      : [],
    riskDistribution,
    decisionDistribution,
    denialStats: {
      totalDenials: 0,
      consecutiveDenials: 0,
      averageDenialRate: 0,
      topDeniedTools: [],
    },
    trend: [],
    topBlockKinds: [],
  };
}

describe("SecurityDashboard", () => {
  const getDashboard = vi.mocked(securityService.getDashboard);
  const getAuditLogs = vi.mocked(securityService.getAuditLogs);
  const getAuditLogsPage = vi.mocked(securityService.getAuditLogsPage);

  beforeEach(() => {
    vi.clearAllMocks();
    getAuditLogs.mockResolvedValue([]);
    getAuditLogsPage.mockResolvedValue({ events: [], total: 0 });
  });

  it("通过统一 securityService 加载，不直接调用 fetch", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    renderSecurity();

    await waitFor(() => expect(getDashboard).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(getAuditLogs).toHaveBeenCalledWith({
        decision: "auto_allowed",
        limit: 200,
      }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByText("权限规则数")).toBeInTheDocument();
    fetchSpy.mockRestore();
  });

  it("审计日志浏览器分页加载并可展开原始事件", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    getAuditLogsPage.mockResolvedValueOnce({
      events: [
        {
          timestamp: "2026-12-26T10:00:00.000Z",
          command: "echo audit",
          originalCommand: "echo audit",
          truncatedResult: "echo audit",
          sessionContext: { sessionId: "s1" },
          matchedRules: ["rule-a"],
          behavior: "ask",
          decision: "auto_allowed",
          riskLevel: "low",
        },
      ],
      total: 1,
    });

    renderSecurity();

    expect(await screen.findByText("echo audit")).toBeInTheDocument();
    fireEvent.click(screen.getByText("echo audit"));
    expect(
      await screen.findByText(/"command": "echo audit"/),
    ).toBeInTheDocument();
  });

  it("审计分页响应结构异常时不崩溃并显示空态", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    getAuditLogsPage.mockResolvedValueOnce({
      events: undefined,
      total: undefined,
    } as never);

    renderSecurity();

    expect(await screen.findByText("权限规则数")).toBeInTheDocument();
    await waitFor(() => expect(getAuditLogsPage).toHaveBeenCalled());
    expect(screen.queryByText("页面发生错误")).not.toBeInTheDocument();
  });

  it("审计导出按 500 条分页拉取全部事件并释放下载资源", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    const allEvents = Array.from({ length: 501 }, (_, index) => ({
      timestamp: `2026-12-26T10:${String(index % 60).padStart(2, "0")}:00.000Z`,
      command: `cmd-${index}`,
      originalCommand: `cmd-${index}`,
      truncatedResult: `cmd-${index}`,
      decision: "auto_allowed",
      riskLevel: "low",
    }));
    getAuditLogsPage.mockImplementation(async (params) => {
      const limit = params?.limit ?? 50;
      const offset = params?.offset ?? 0;
      return {
        events: allEvents.slice(offset, offset + limit),
        total: allEvents.length,
      };
    });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    const createMock = vi.fn((_blob: Blob) => "blob:audit");
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;
    HTMLAnchorElement.prototype.click = vi.fn();

    const { unmount } = renderSecurity();
    try {
      await waitFor(() =>
        expect(screen.getByText("权限规则数")).toBeInTheDocument(),
      );
      const exportButton = await screen.findByRole("button", {
        name: "导出审计日志",
      });
      await waitFor(() => expect(exportButton).toBeEnabled());
      fireEvent.click(exportButton);

      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
      const blob = createMock.mock.calls[0]?.[0];
      const payload = JSON.parse(await blob!.text()) as {
        exportedAt: string;
        events: Array<{ command: string }>;
        total: number;
        truncated: boolean;
      };
      expect(payload.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(payload.total).toBe(501);
      expect(payload.events).toHaveLength(501);
      expect(payload.events[500]?.command).toBe("cmd-500");
      expect(payload.truncated).toBe(false);
      expect(getAuditLogsPage).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 500, offset: 0 }),
      );
      expect(getAuditLogsPage).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 500, offset: 500 }),
      );
      expect(revokeMock).toHaveBeenCalledWith("blob:audit");
      unmount();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });

  it("审计筛选条件与分页从 URL 深链恢复", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    const { container } = renderSecurity(
      "/logs?auditSearch=echo&auditDecision=auto_allowed&auditRisk=low&auditFrom=2026-12-01&auditTo=2026-12-31&auditOffset=20",
    );

    await waitFor(() =>
      expect(getAuditLogsPage).toHaveBeenCalledWith(
        expect.objectContaining({
          search: "echo",
          decision: "auto_allowed",
          riskLevel: "low",
          offset: 20,
          limit: 20,
          from: new Date("2026-12-01T00:00:00").toISOString(),
          to: new Date("2026-12-31T23:59:59.999").toISOString(),
        }),
      ),
    );
    expect(container.querySelector('input[type="text"]')).toHaveValue("echo");
  });

  it("非法 auditFrom/auditTo 深链不崩溃并忽略日期筛选", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    renderSecurity("/logs?auditFrom=bad-date&auditTo=2026-99-99");

    await waitFor(() => expect(getAuditLogsPage).toHaveBeenCalled());
    const firstCall = getAuditLogsPage.mock.calls[0]?.[0];
    expect(firstCall?.from).toBeUndefined();
    expect(firstCall?.to).toBeUndefined();
    expect(await screen.findByText("权限规则数")).toBeInTheDocument();
  });

  it("非法 auditDecision/auditRisk URL 参数回退 all", async () => {
    getDashboard.mockResolvedValueOnce(dashboardData(1));
    const { container } = renderSecurity(
      "/logs?auditDecision=bogus&auditRisk=unknown",
    );
    await waitFor(() => expect(getAuditLogsPage).toHaveBeenCalled());
    const firstCall = getAuditLogsPage.mock.calls[0]?.[0];
    expect(firstCall?.decision).toBeUndefined();
    expect(firstCall?.riskLevel).toBeUndefined();
    const selects = container.querySelectorAll("select");
    expect(selects).toHaveLength(2);
    expect(selects[0]).toHaveValue("all");
    expect(selects[1]).toHaveValue("all");
  });

  it("加载失败显示错误态和重试，而不是伪装成未激活空态", async () => {
    getDashboard
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(dashboardData(1));

    renderSecurity();

    expect(await screen.findByText("network down")).toBeInTheDocument();
    expect(
      screen.queryByText("安全仪表盘尚未激活，请确保后端安全服务已启动。"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(getDashboard).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("权限规则数")).toBeInTheDocument();
  });
});
