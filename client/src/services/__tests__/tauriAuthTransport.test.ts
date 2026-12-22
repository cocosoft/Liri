/**
 * P0-B：Tauri 加固模式下（密钥仅 Rust 持有）前端不得走裸 fetch —— 必须经代理/
 * 统一流式通道，由 Rust 注入 X-API-Key，否则 /v1/events、/resume、checkpoint、
 * 非流式写入全部 401。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  createStreamReader: vi.fn(),
}));

vi.mock("../tauriProxy", () => ({
  isTauri: true,
  proxyFetch: mocks.proxyFetch,
  createStreamReader: mocks.createStreamReader,
  getTauriCore: vi.fn(async () => null),
  DEFAULT_TIMEOUT: 30000,
}));

vi.mock("../httpClient", () => ({
  createStreamReader: mocks.createStreamReader,
  http: {},
}));

import { chatService } from "../chatService";
import { sseService } from "../sseService";

function fakeReader(payloads: Uint8Array[] = []) {
  let i = 0;
  return {
    read: async () =>
      i >= payloads.length
        ? { done: true, value: new Uint8Array() }
        : { done: false, value: payloads[i++] },
    cancel: async () => {},
    releaseLock: () => {},
  };
}

describe("Tauri 传输统一（禁止裸 fetch）", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.proxyFetch.mockReset();
    mocks.createStreamReader.mockReset();
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("raw fetch is forbidden in Tauri transport"));
  });

  afterEach(() => {
    sseService.disconnect();
    fetchSpy.mockRestore();
  });

  it("非流式 JSON 请求（steer）走 proxyFetch，不调用全局 fetch", async () => {
    mocks.proxyFetch.mockResolvedValueOnce({
      ok: true,
      data: { queued: true },
    });

    const res = await chatService.steerSession("sess-1", "please continue");

    expect(res).toEqual({ queued: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
    const [method, url, , body] = mocks.proxyFetch.mock.calls[0] as unknown[];
    expect(method).toBe("POST");
    expect(String(url)).toContain("/steer");
    expect(body).toEqual({ message: "please continue" });
  });

  it("SSE connect 走 createStreamReader（Rust 代理），不调用全局 fetch", async () => {
    mocks.createStreamReader.mockResolvedValueOnce(fakeReader([]));

    sseService.connect();
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.createStreamReader).toHaveBeenCalledTimes(1);
    const [path, opts] = mocks.createStreamReader.mock.calls[0] as unknown[];
    expect(String(path)).toContain("/v1/events");
    expect((opts as { headers?: Record<string, string> }).headers).toBeTruthy();
  });
});
