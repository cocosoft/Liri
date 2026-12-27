import { useCallback, useEffect, useRef, useState } from "react";

export interface LogPageResult<TLog> {
  logs: TLog[];
  total: number;
  hasMore?: boolean;
  nextCursor?: string | null;
}

export interface LogPageRequest<TFilters> {
  filters: TFilters;
  limit: number;
  offset: number;
  cursor?: string;
  signal: AbortSignal;
}

export interface UseLogQueryOptions<TLog, TFilters> {
  enabled?: boolean;
  filters: TFilters;
  fetchPage: (
    request: LogPageRequest<TFilters>,
  ) => Promise<LogPageResult<TLog>>;
  limit?: number;
  debounceMs?: number;
  getKey: (log: TLog) => string;
}

export interface UseLogQueryResult<TLog> {
  logs: TLog[];
  total: number;
  isLoading: boolean;
  isLoadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  nextCursor: string | null;
  /** 至少完成过一次 reset 查询（成功或失败） */
  hasLoaded: boolean;
  loadMore: () => void;
  retry: () => void;
  /** 实时流收到的新日志：按 key 去重后前置到列表（最新在前） */
  prependLiveLogs: (entries: TLog[]) => void;
}

interface LogQueryState<TLog> {
  logs: TLog[];
  total: number;
  isLoading: boolean;
  isLoadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  nextCursor: string | null;
}

const INITIAL_STATE = {
  logs: [],
  total: 0,
  isLoading: false,
  isLoadingMore: false,
  error: null,
  hasMore: false,
  nextCursor: null,
};

/**
 * 统一日志分页查询 Hook。
 *
 * - 请求序号 + AbortController：筛选变化会中止旧请求并丢弃晚到的旧响应；
 * - 搜索/筛选防抖：连续输入只在窗口结束后发一次请求；
 * - 游标优先、offset 兜底：兼容旧接口；加载更多按 key 去重并防重入；
 * - loading/error/empty 三态由调用方直接消费。
 */
export function useLogQuery<TLog, TFilters>(
  options: UseLogQueryOptions<TLog, TFilters>,
): UseLogQueryResult<TLog> {
  const {
    enabled = true,
    filters,
    fetchPage,
    limit = 50,
    debounceMs = 250,
    getKey,
  } = options;

  const [state, setState] = useState<LogQueryState<TLog>>(() => ({
    ...INITIAL_STATE,
    logs: [],
  }));
  const [hasLoaded, setHasLoaded] = useState(false);

  const latestRef = useRef({ filters, fetchPage, getKey });
  latestRef.current = { filters, fetchPage, getKey };

  const filtersKey = JSON.stringify(filters);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const offsetRef = useRef(0);
  const cursorRef = useRef<string | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasStartedRef = useRef(false);

  const executeReset = useCallback(async () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    loadingRef.current = true;
    loadingMoreRef.current = false;
    offsetRef.current = 0;
    cursorRef.current = null;

    setState({
      ...INITIAL_STATE,
      logs: [],
      isLoading: true,
    });

    try {
      const result = await latestRef.current.fetchPage({
        filters: latestRef.current.filters,
        limit,
        offset: 0,
        signal: controller.signal,
      });
      if (seq !== seqRef.current || controller.signal.aborted) return;
      loadingRef.current = false;
      setHasLoaded(true);
      offsetRef.current = result.logs.length;
      cursorRef.current = result.nextCursor ?? null;
      const logs = result.logs;
      const hasMore =
        result.hasMore !== undefined
          ? result.hasMore
          : logs.length < result.total;
      setState({
        logs,
        total: result.total,
        isLoading: false,
        isLoadingMore: false,
        error: null,
        hasMore,
        nextCursor: result.nextCursor ?? null,
      });
    } catch (err) {
      // @ignore-catch: 失败写入 state.error 由 UI 展示并提供重试
      if (seq !== seqRef.current || controller.signal.aborted) return;
      loadingRef.current = false;
      loadingMoreRef.current = false;
      setHasLoaded(true);
      setState({
        ...INITIAL_STATE,
        logs: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [limit]);

  const executeLoadMore = useCallback(async () => {
    if (loadingRef.current || loadingMoreRef.current) return;
    const seq = seqRef.current;
    const controller = abortRef.current ?? new AbortController();
    if (!abortRef.current) abortRef.current = controller;
    loadingMoreRef.current = true;
    setState((prev) => ({
      ...prev,
      isLoadingMore: true,
      error: null,
    }));

    try {
      const result = await latestRef.current.fetchPage({
        filters: latestRef.current.filters,
        limit,
        offset: offsetRef.current,
        cursor: cursorRef.current ?? undefined,
        signal: controller.signal,
      });
      if (seq !== seqRef.current || controller.signal.aborted) return;
      loadingMoreRef.current = false;
      offsetRef.current += result.logs.length;
      cursorRef.current = result.nextCursor ?? null;
      setState((prev) => {
        const seen = new Set(prev.logs.map(latestRef.current.getKey));
        const appended = result.logs.filter((log) => {
          const key = latestRef.current.getKey(log);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        const logs = [...prev.logs, ...appended];
        const hasMore =
          result.hasMore !== undefined
            ? result.hasMore
            : logs.length < result.total;
        return {
          logs,
          total: result.total,
          isLoading: false,
          isLoadingMore: false,
          error: null,
          hasMore,
          nextCursor: result.nextCursor ?? null,
        };
      });
    } catch (err) {
      // @ignore-catch: 失败写入 state.error 由 UI 展示并提供重试
      if (seq !== seqRef.current || controller.signal.aborted) return;
      loadingMoreRef.current = false;
      setState((prev) => ({
        ...prev,
        isLoadingMore: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [limit]);

  useEffect(() => {
    if (!enabled) {
      abortRef.current?.abort();
      loadingRef.current = false;
      loadingMoreRef.current = false;
      return;
    }
    // 首次进入立即加载；后续筛选变化才走防抖，避免首屏空等。
    const delay = hasStartedRef.current ? debounceMs : 0;
    hasStartedRef.current = true;
    const timer = setTimeout(() => {
      debounceTimerRef.current = null;
      void executeReset();
    }, delay);
    debounceTimerRef.current = timer;
    return () => {
      clearTimeout(timer);
      if (debounceTimerRef.current === timer) {
        debounceTimerRef.current = null;
      }
    };
  }, [enabled, filtersKey, debounceMs, executeReset]);

  useEffect(() => {
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
    };
  }, []);

  const loadMore = useCallback(() => {
    void executeLoadMore();
  }, [executeLoadMore]);

  const retry = useCallback(() => {
    void executeReset();
  }, [executeReset]);

  const prependLiveLogs = useCallback((entries: TLog[]) => {
    if (entries.length === 0) return;
    setState((prev) => {
      const seen = new Set(prev.logs.map(latestRef.current.getKey));
      const fresh = entries.filter((log) => {
        const key = latestRef.current.getKey(log);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (fresh.length === 0) return prev;
      return {
        ...prev,
        logs: [...fresh, ...prev.logs],
        total: prev.total + fresh.length,
      };
    });
  }, []);

  return {
    ...state,
    hasLoaded,
    loadMore,
    retry,
    prependLiveLogs,
  };
}
