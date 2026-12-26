import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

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

    render(<SecurityDashboard />);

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

    render(<SecurityDashboard />);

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

    render(<SecurityDashboard />);

    expect(await screen.findByText("权限规则数")).toBeInTheDocument();
    await waitFor(() => expect(getAuditLogsPage).toHaveBeenCalled());
    expect(screen.queryByText("页面发生错误")).not.toBeInTheDocument();
  });

  it("加载失败显示错误态和重试，而不是伪装成未激活空态", async () => {
    getDashboard
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(dashboardData(1));

    render(<SecurityDashboard />);

    expect(await screen.findByText("network down")).toBeInTheDocument();
    expect(
      screen.queryByText("安全仪表盘尚未激活，请确保后端安全服务已启动。"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(getDashboard).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("权限规则数")).toBeInTheDocument();
  });
});
