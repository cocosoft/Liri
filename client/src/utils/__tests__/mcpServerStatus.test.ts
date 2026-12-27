import { describe, expect, it } from "vitest";
import { resolveMcpServerStatus } from "../mcpServerStatus";

describe("resolveMcpServerStatus（Issue #261）", () => {
  it("禁用优先于连接状态", () => {
    expect(resolveMcpServerStatus({ enabled: false, connected: true })).toBe(
      "disabled",
    );
    expect(resolveMcpServerStatus({ enabled: false, connected: false })).toBe(
      "disabled",
    );
  });

  it("启用时区分已连接与未连接", () => {
    expect(resolveMcpServerStatus({ enabled: true, connected: true })).toBe(
      "connected",
    );
    expect(resolveMcpServerStatus({ enabled: true, connected: false })).toBe(
      "notConnected",
    );
  });
});
