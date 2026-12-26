import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useLogQuery } from "../hooks/useLogQuery";

interface TestLog {
  id: string;
  message: string;
}

interface TestFilters {
  level: string;
  search: string;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useLogQuery", () => {
  it("加载中切换筛选会发起新请求，并丢弃晚到的旧响应", async () => {
    const first = deferred<{ logs: TestLog[]; total: number }>();
    const second = deferred<{ logs: TestLog[]; total: number }>();
    const signals: AbortSignal[] = [];
    const fetchPage = vi
      .fn()
      .mockImplementationOnce((params: { signal: AbortSignal }) => {
        signals.push(params.signal);
        return first.promise;
      })
      .mockImplementationOnce((params: { signal: AbortSignal }) => {
        signals.push(params.signal);
        return second.promise;
      });

    const initialFilters: TestFilters = { level: "all", search: "" };
    const { result, rerender } = renderHook(
      ({ filters }) =>
        useLogQuery<TestLog, TestFilters>({
          enabled: true,
          filters,
          fetchPage,
          limit: 50,
          debounceMs: 0,
          getKey: (log) => log.id,
        }),
      { initialProps: { filters: initialFilters } },
    );

    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    expect(result.current.isLoading).toBe(true);

    rerender({ filters: { level: "all", search: "new" } });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    expect(signals[0].aborted).toBe(true);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.logs).toEqual([]);

    await act(async () => {
      second.resolve({
        logs: [{ id: "2", message: "new-result" }],
        total: 1,
      });
    });
    await waitFor(() =>
      expect(result.current.logs).toEqual([{ id: "2", message: "new-result" }]),
    );
    expect(result.current.isLoading).toBe(false);

    await act(async () => {
      first.resolve({
        logs: [{ id: "1", message: "stale-result" }],
        total: 1,
      });
    });
    await waitFor(() => expect(result.current.logs).toHaveLength(1));
    expect(result.current.logs[0].message).toBe("new-result");
  });

  it("加载更多防重入、按 ID 去重并优先使用游标", async () => {
    const page1 = deferred<{
      logs: TestLog[];
      total: number;
      hasMore: boolean;
      nextCursor: string | null;
    }>();
    const page2 = deferred<{
      logs: TestLog[];
      total: number;
      hasMore: boolean;
      nextCursor: string | null;
    }>();
    const fetchPage = vi
      .fn()
      .mockImplementationOnce(() => page1.promise)
      .mockImplementationOnce(() => page2.promise);

    const filters: TestFilters = { level: "all", search: "" };
    const { result } = renderHook(() =>
      useLogQuery<TestLog, TestFilters>({
        enabled: true,
        filters,
        fetchPage,
        limit: 2,
        debounceMs: 0,
        getKey: (log) => log.id,
      }),
    );

    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    await act(async () => {
      page1.resolve({
        logs: [
          { id: "a", message: "a" },
          { id: "b", message: "b" },
        ],
        total: 3,
        hasMore: true,
        nextCursor: "cursor-1",
      });
    });
    await waitFor(() => expect(result.current.logs).toHaveLength(2));
    expect(result.current.hasMore).toBe(true);

    act(() => {
      void result.current.loadMore();
      void result.current.loadMore();
    });

    expect(fetchPage).toHaveBeenCalledTimes(2);
    const secondCall = fetchPage.mock.calls[1][0] as {
      cursor?: string;
      offset: number;
    };
    expect(secondCall.cursor).toBe("cursor-1");

    await act(async () => {
      page2.resolve({
        logs: [
          { id: "b", message: "b" },
          { id: "c", message: "c" },
        ],
        total: 3,
        hasMore: false,
        nextCursor: null,
      });
    });
    await waitFor(() => expect(result.current.logs).toHaveLength(3));
    expect(result.current.logs.map((log) => log.id)).toEqual(["a", "b", "c"]);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.isLoadingMore).toBe(false);
  });

  it("加载失败暴露错误并清空旧列表，retry 可恢复", async () => {
    const fetchPage = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({
        logs: [{ id: "ok", message: "recovered" }],
        total: 1,
      });

    const { result } = renderHook(() =>
      useLogQuery<TestLog, TestFilters>({
        enabled: true,
        filters: { level: "all", search: "" },
        fetchPage,
        limit: 50,
        debounceMs: 0,
        getKey: (log) => log.id,
      }),
    );

    await waitFor(() => expect(result.current.error).toBe("boom"));
    expect(result.current.isLoading).toBe(false);
    expect(result.current.logs).toEqual([]);

    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.logs).toHaveLength(1));
    expect(result.current.error).toBeNull();
    expect(result.current.logs[0].id).toBe("ok");
  });

  it("prependLiveLogs 按 key 去重前置实时日志并更新 total", async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      logs: [
        { id: "b", message: "b" },
        { id: "a", message: "a" },
      ],
      total: 2,
    });
    const { result } = renderHook(() =>
      useLogQuery<TestLog, TestFilters>({
        enabled: true,
        filters: { level: "all", search: "" },
        fetchPage,
        limit: 50,
        debounceMs: 0,
        getKey: (log) => log.id,
      }),
    );

    await waitFor(() => expect(result.current.logs).toHaveLength(2));

    act(() => {
      result.current.prependLiveLogs([
        { id: "c", message: "c" },
        { id: "b", message: "b" },
      ]);
    });
    expect(result.current.logs.map((log) => log.id)).toEqual(["c", "b", "a"]);
    expect(result.current.total).toBe(3);

    act(() => {
      result.current.prependLiveLogs([{ id: "c", message: "c" }]);
    });
    expect(result.current.logs.map((log) => log.id)).toEqual(["c", "b", "a"]);
    expect(result.current.total).toBe(3);
  });

  it("连续输入搜索词只在防抖窗口后发起一次请求", async () => {
    const fetchPage = vi.fn().mockResolvedValue({ logs: [], total: 0 });
    const { rerender } = renderHook(
      ({ filters }) =>
        useLogQuery<TestLog, TestFilters>({
          enabled: true,
          filters,
          fetchPage,
          limit: 50,
          debounceMs: 40,
          getKey: (log) => log.id,
        }),
      { initialProps: { filters: { level: "all", search: "" } } },
    );

    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));

    rerender({ filters: { level: "all", search: "a" } });
    rerender({ filters: { level: "all", search: "ab" } });
    rerender({ filters: { level: "all", search: "abc" } });

    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    const lastCall = fetchPage.mock.calls[1][0] as {
      filters: TestFilters;
    };
    expect(lastCall.filters.search).toBe("abc");
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });
});
