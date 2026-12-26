import { beforeEach, describe, expect, it, vi } from "vitest";

const postMock = vi.hoisted(() => vi.fn());

vi.mock("../services/httpClient", () => ({
  http: {
    get: vi.fn(),
    post: postMock,
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    stream: vi.fn(),
  },
  httpLegacy: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  setHttpTimeout: vi.fn(),
}));

import { sessionService } from "../services/sessionService";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sessionService.recoverStaleSession", () => {
  it("POST recover-stale 并返回恢复结果", async () => {
    postMock.mockResolvedValue({
      ok: true,
      data: { success: true, recovered: true },
    });
    const result = await sessionService.recoverStaleSession("s1");
    expect(postMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/recover-stale",
    );
    expect(result).toEqual({ success: true, recovered: true });
  });

  it("后端失败时抛错", async () => {
    postMock.mockResolvedValue({
      ok: false,
      error: { message: "recover failed" },
    });
    await expect(sessionService.recoverStaleSession("s1")).rejects.toThrow(
      "recover failed",
    );
  });
});
