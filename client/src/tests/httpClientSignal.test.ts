/**
 * HTTP 客户端外部 AbortSignal 取消回归（P1-11/P1-12）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "../services/httpClient";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("httpClient signal", () => {
  it("外部 signal abort 会取消请求并返回取消错误", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const pending = http.post(
      "/v1/voice/tts",
      { text: "hello" },
      { signal: controller.signal },
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();

    const result = await Promise.race([
      pending,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 800)),
    ]);
    expect(result).not.toBe("timeout");
    if (result !== "timeout") {
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("取消");
    }
  });
});
