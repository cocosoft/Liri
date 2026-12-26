import { describe, expect, it, vi } from "vitest";

const getMock = vi.fn();

vi.mock("../services/httpClient", () => ({
  httpLegacy: {
    get: (...args: unknown[]) => getMock(...args),
  },
  http: {},
}));

import { securityService } from "../services/securityService";

describe("securityService.getAuditLogsPage", () => {
  it("兼容旧后端返回数组，归一化为 events/total", async () => {
    const legacyEvents = [
      {
        timestamp: "2026-12-26T10:00:00.000Z",
        command: "ls",
        originalCommand: "ls",
        truncatedResult: "ls",
        decision: "auto_allowed",
        riskLevel: "low",
      },
    ];
    getMock.mockResolvedValueOnce(legacyEvents);

    const result = await securityService.getAuditLogsPage({
      limit: 20,
      offset: 0,
    });

    expect(result).toEqual({ events: legacyEvents, total: 1 });
  });

  it("非法响应结构抛出明确错误而不是崩溃", async () => {
    getMock.mockResolvedValueOnce({ unexpected: true });
    await expect(securityService.getAuditLogsPage()).rejects.toThrow(
      "加载审计日志失败",
    );
  });
});
