import { describe, expect, it } from "vitest";
import {
  isMailConfiguredFromStatus,
  mailAccountCountFromStatus,
} from "../officeStatus";

function statusResponse(accountCount: unknown): unknown {
  return {
    ok: true,
    data: {
      code: 200,
      message: "ok",
      data: { status: "ready", accountCount, imapEnabled: true },
    },
  };
}

describe("officeStatus · 邮箱已配置判定", () => {
  it("accountCount > 0 才视为已配置", () => {
    expect(mailAccountCountFromStatus(statusResponse(1))).toBe(1);
    expect(isMailConfiguredFromStatus(statusResponse(1))).toBe(true);
  });

  it("accountCount = 0 视为未配置（即使 HTTP 层 ok=true）", () => {
    expect(mailAccountCountFromStatus(statusResponse(0))).toBe(0);
    expect(isMailConfiguredFromStatus(statusResponse(0))).toBe(false);
  });

  it("错误响应 / null / 畸形结构均视为未配置", () => {
    expect(
      isMailConfiguredFromStatus({
        ok: false,
        error: { code: 500, message: "boom" },
      }),
    ).toBe(false);
    expect(isMailConfiguredFromStatus(null)).toBe(false);
    expect(isMailConfiguredFromStatus(undefined)).toBe(false);
    expect(isMailConfiguredFromStatus({ ok: true, data: {} })).toBe(false);
    expect(
      mailAccountCountFromStatus({
        ok: true,
        data: { data: { accountCount: "3" } },
      }),
    ).toBe(0);
    expect(
      mailAccountCountFromStatus({
        ok: true,
        data: { data: { accountCount: -2 } },
      }),
    ).toBe(0);
  });
});
