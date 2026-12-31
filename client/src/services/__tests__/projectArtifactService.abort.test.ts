/**
 * #2739：项目文件列表请求支持外部 AbortSignal 与 8s 超时，避免挂起/重复报错。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchProjectFiles } from "../projectArtifactService";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function hangingFetch() {
  let observedSignal: AbortSignal | undefined;
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    observedSignal = init?.signal ?? undefined;
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        return;
      }
      signal?.addEventListener(
        "abort",
        () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true },
      );
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, signal: () => observedSignal };
}

describe("#2739 fetchProjectFiles 取消与超时", () => {
  it("8s 超时触发 AbortSignal 并拒绝", async () => {
    vi.useFakeTimers();
    const { fetchMock, signal } = hangingFetch();
    const pending = expect(fetchProjectFiles("p-timeout")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(8000);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signal()?.aborted).toBe(true);
  });

  it("外部 signal 取消立即中止请求", async () => {
    const { fetchMock } = hangingFetch();
    const external = new AbortController();
    const pending = expect(
      fetchProjectFiles("p-external", external.signal),
    ).rejects.toThrow();
    external.abort();
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
