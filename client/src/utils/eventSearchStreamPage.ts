import type { EventSearchHitLike } from "./eventSearchResults";

/** SSE 分页单页请求的命中结构（兼容全局事件搜索字段） */
export interface EventSearchStreamPageHit extends EventSearchHitLike {
  sessionTitle?: string;
  time?: number;
  role?: string;
  toolName?: string;
  messageId?: string;
  snippet?: string;
  surface?: "current" | "shadowed" | "log-only";
}

export interface EventSearchStreamPageResult<
  T extends EventSearchHitLike = EventSearchStreamPageHit,
> {
  hits: T[];
  total: number;
  nextCursor?: string;
  staleCursor?: boolean;
}

export interface EventSearchStreamPageStreamOptions {
  q: string;
  cursor?: string;
  limit?: number;
}

export interface EventSearchStreamPageStreamHandlers<
  T extends EventSearchHitLike = EventSearchStreamPageHit,
> {
  onPartial?: (payload: { hits: T[]; searchedSessions?: number }) => void;
  onFinal?: (payload: {
    hits: T[];
    total: number;
    nextCursor?: string;
    staleCursor?: boolean;
  }) => void;
  onError?: (err: unknown) => void;
}

export type EventSearchStreamPageStreamFn<
  T extends EventSearchHitLike = EventSearchStreamPageHit,
> = (
  opts: EventSearchStreamPageStreamOptions,
  handlers: EventSearchStreamPageStreamHandlers<T>,
) => Promise<AbortController>;

export interface RequestEventSearchStreamPageParams<
  T extends EventSearchHitLike = EventSearchStreamPageHit,
> {
  q: string;
  cursor: string;
  limit?: number;
  searchAllEventsStream: EventSearchStreamPageStreamFn<T>;
  onController?: (controller: AbortController) => void;
}

/**
 * 2026-12-27（Phase 37）：以 SSE 流式端点请求事件搜索的下一页。
 * 分页场景不使用未分页的 partial hits，只以 final 权威分页解析结果；
 * 流错误通过 reject 交给调用方回退同步分页接口。
 */
export function requestEventSearchStreamPage<
  T extends EventSearchHitLike = EventSearchStreamPageHit,
>(
  params: RequestEventSearchStreamPageParams<T>,
): Promise<EventSearchStreamPageResult<T>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: EventSearchStreamPageResult<T>) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    void params
      .searchAllEventsStream(
        {
          q: params.q,
          cursor: params.cursor,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        },
        {
          onPartial: () => {},
          onFinal: (payload) => {
            finish({
              hits: payload.hits ?? [],
              total: payload.total,
              ...(payload.nextCursor !== undefined
                ? { nextCursor: payload.nextCursor }
                : {}),
              ...(payload.staleCursor !== undefined
                ? { staleCursor: payload.staleCursor }
                : {}),
            });
          },
          onError: fail,
        },
      )
      .then((controller) => {
        params.onController?.(controller);
      })
      .catch(fail);
  });
}
