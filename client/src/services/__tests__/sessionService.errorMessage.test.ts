import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock("../httpClient", () => ({
  http: { get: mocks.get, post: mocks.post },
  default: { get: mocks.get, post: mocks.post },
}));

import { sessionService } from "../sessionService";
import { extractApiErrorMessage } from "../httpUtils";

describe("sessionService archive/unarchive error messages (issue #2729)", () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.post.mockReset();
  });

  it("extracts message/payload from ApiError objects with fallback", () => {
    expect(
      extractApiErrorMessage(
        {
          code: 409,
          message: "会话正在运行，请先停止当前轮次再归档",
          payload: { error: { code: "session_streaming", message: "payload" } },
        },
        "fallback",
      ),
    ).toBe("会话正在运行，请先停止当前轮次再归档");
    expect(
      extractApiErrorMessage(
        {
          code: 409,
          message: "",
          payload: { error: { message: "payload msg" } },
        },
        "fallback",
      ),
    ).toBe("payload msg");
    expect(extractApiErrorMessage("plain error", "fallback")).toBe(
      "plain error",
    );
    expect(extractApiErrorMessage(null, "fallback")).toBe("fallback");
  });

  it("archive preserves backend 409 session_streaming message instead of generic fallback", async () => {
    mocks.post.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 409,
        message: "会话正在运行，请先停止当前轮次再归档",
        payload: {
          error: {
            code: "session_streaming",
            message: "会话正在运行，请先停止当前轮次再归档",
          },
        },
      },
    });
    await expect(sessionService.archive("session-running")).rejects.toThrow(
      "会话正在运行，请先停止当前轮次再归档",
    );
  });

  it("unarchive also preserves backend error message", async () => {
    mocks.post.mockResolvedValueOnce({
      ok: false,
      error: { code: 404, message: "会话不存在" },
    });
    await expect(sessionService.unarchive("missing")).rejects.toThrow(
      "会话不存在",
    );
  });
});
