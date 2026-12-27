/**
 * sessionService 历史/回收站/全事件流方法组（P2 切片 20 / issue #1623 自 sessionService.ts 抽出）
 */
import { getOTelTracing } from "../monitoring/otel";
import { http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import i18n from "../i18n";

export const sessionServiceHistoryMethods = {
  /** 2026-12-26（Phase 21）：只读历史时点回放（untilSeq 缺省 = 当前尾部） */
  getSessionTimeline: (
    sessionId: string,
    untilSeq?: number,
  ): Promise<{
    sessionId: string;
    untilSeq: number | null;
    tailSeq: number;
    eventCount: number;
    isHistoricalSlice: boolean;
    messages: Array<{
      id?: string;
      role?: string;
      content?: unknown;
      [key: string]: unknown;
    }>;
  }> => {
    return getOTelTracing().asyncWrap("services:session:timeline", async () => {
      const params: Record<string, string> = {};
      if (untilSeq !== undefined) params.untilSeq = String(untilSeq);
      const res = await apiHttp.get<{
        sessionId: string;
        untilSeq: number | null;
        tailSeq: number;
        eventCount: number;
        isHistoricalSlice: boolean;
        messages: Array<{
          id?: string;
          role?: string;
          content?: unknown;
          [key: string]: unknown;
        }>;
      }>(ENDPOINTS.session.timeline(sessionId), { params });
      if (!res.ok || !res.data) {
        throw new Error(
          typeof res.error === "string" && res.error
            ? res.error
            : "读取会话历史时点失败",
        );
      }
      return res.data;
    });
  },

  /** 2026-12-27 Issue #388：关闭未使用空白 sidechat 时静默归档（对标 DSH archiveUnused） */
  archiveUnusedSideChat: (
    sessionId: string,
  ): Promise<{
    archived: boolean;
    reason: "used" | "unused";
    archivedAt?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:archiveUnusedSideChat",
      async () => {
        const res = await apiHttp.post<{
          archived: boolean;
          reason: "used" | "unused";
          archivedAt?: string;
        }>(ENDPOINTS.session.sideChatArchiveUnused(sessionId), {});
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "归档未使用侧会话失败");
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26（Phase 17）：恢复启动期崩溃残留的异常/stale 会话 */
  recoverStaleSession: (
    sessionId: string,
  ): Promise<{ success: boolean; recovered: boolean }> => {
    return getOTelTracing().asyncWrap(
      "services:session:recoverStale",
      async () => {
        const res = await apiHttp.post<{
          success: boolean;
          recovered: boolean;
        }>(ENDPOINTS.session.recoverStale(sessionId));
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.recoverStaleFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26（Phase 35）：会话回收站列表 */
  listTrashSessions: (): Promise<{
    items: Array<{
      trashId: string;
      sessionId: string;
      deletedAt: number;
      title?: string;
      messageCount?: number;
    }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:listTrash",
      async () => {
        const res = await apiHttp.get<{
          items: Array<{
            trashId: string;
            sessionId: string;
            deletedAt: number;
            title?: string;
            messageCount?: number;
          }>;
        }>(ENDPOINTS.session.trash);
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.sessionTrashListFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26（Phase 35）：从回收站恢复会话 */
  restoreTrashSession: (
    sessionId: string,
    trashId?: string,
  ): Promise<{ ok: boolean; sessionId: string }> => {
    return getOTelTracing().asyncWrap(
      "services:session:restoreTrash",
      async () => {
        const res = await apiHttp.post<{ ok: boolean; sessionId: string }>(
          ENDPOINTS.session.restoreFromTrash(sessionId),
          trashId ? { trashId } : undefined,
        );
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.sessionTrashRestoreFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26：跨会话结构化事件 SSE 流式搜索（partial 增量 + final 权威分页） */
  searchAllEventsStream: (
    opts: {
      q: string;
      types?: string[];
      kinds?: Array<"message" | "tool">;
      surfaces?: Array<"current" | "shadowed" | "log-only">;
      moduleType?: string;
      includeArchived?: boolean;
      limit?: number;
      cursor?: string;
    },
    handlers?: {
      onPartial?: (payload: {
        hits: Array<{
          seq: number;
          type: string;
          time: number;
          role?: string;
          toolName?: string;
          messageId?: string;
          surface: "current" | "shadowed" | "log-only";
          snippet: string;
          score: number;
          sessionId: string;
          sessionTitle?: string;
        }>;
        searchedSessions?: number;
      }) => void;
      onFinal?: (payload: {
        hits: Array<{
          seq: number;
          type: string;
          time: number;
          role?: string;
          toolName?: string;
          messageId?: string;
          surface: "current" | "shadowed" | "log-only";
          snippet: string;
          score: number;
          sessionId: string;
          sessionTitle?: string;
        }>;
        total: number;
        nextCursor?: string;
        revision?: string;
        staleCursor?: boolean;
        searchedSessions?: number;
        filteredSessions?: { archivedExcluded: number; moduleExcluded: number };
        truncated?: boolean;
        truncationReasons?: string[];
      }) => void;
      onError?: (err: unknown) => void;
    },
  ): Promise<AbortController> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchAllEventsStream",
      async () => {
        const params = new URLSearchParams();
        params.set("q", opts.q);
        if (opts.types?.length) params.set("types", opts.types.join(","));
        if (opts.kinds?.length) params.set("kinds", opts.kinds.join(","));
        if (opts.surfaces?.length)
          params.set("surface", opts.surfaces.join(","));
        if (opts.moduleType) params.set("moduleType", opts.moduleType);
        if (opts.includeArchived) params.set("includeArchived", "true");
        if (opts.limit !== undefined) params.set("limit", String(opts.limit));
        if (opts.cursor) params.set("cursor", opts.cursor);
        return apiHttp.stream(
          `${ENDPOINTS.session.allEventsSearchStream}?${params.toString()}`,
          (data, eventName) => {
            try {
              const payload = JSON.parse(data) as {
                type?: string;
                hits?: Array<{
                  seq: number;
                  type: string;
                  time: number;
                  role?: string;
                  toolName?: string;
                  messageId?: string;
                  surface: "current" | "shadowed" | "log-only";
                  snippet: string;
                  score: number;
                  sessionId: string;
                  sessionTitle?: string;
                }>;
                error?: string;
                searchedSessions?: number;
                [key: string]: unknown;
              };
              if (eventName === "partial" || payload.type === "partial") {
                handlers?.onPartial?.({
                  hits: payload.hits ?? [],
                  searchedSessions: payload.searchedSessions,
                });
                return;
              }
              if (eventName === "final" || payload.type === "final") {
                handlers?.onFinal?.({
                  hits: payload.hits ?? [],
                  total: Number(payload.total ?? 0),
                  nextCursor:
                    typeof payload.nextCursor === "string"
                      ? payload.nextCursor
                      : undefined,
                  revision:
                    typeof payload.revision === "string"
                      ? payload.revision
                      : undefined,
                  staleCursor:
                    typeof payload.staleCursor === "boolean"
                      ? payload.staleCursor
                      : undefined,
                  searchedSessions:
                    typeof payload.searchedSessions === "number"
                      ? payload.searchedSessions
                      : undefined,
                  filteredSessions: payload.filteredSessions as
                    | { archivedExcluded: number; moduleExcluded: number }
                    | undefined,
                  truncated:
                    typeof payload.truncated === "boolean"
                      ? payload.truncated
                      : undefined,
                  truncationReasons: Array.isArray(payload.truncationReasons)
                    ? (payload.truncationReasons as string[])
                    : undefined,
                });
                return;
              }
              if (eventName === "error" || payload.type === "error") {
                handlers?.onError?.(
                  new Error(
                    payload.error || i18n.t("chat.allEventsSearchStreamFailed"),
                  ),
                );
              }
            } catch (err) {
              // @ignore-catch — 交给调用方 onError 显式终止/回退同步搜索
              handlers?.onError?.(err);
            }
          },
          { onError: handlers?.onError },
        );
      },
    );
  },

  /** 2026-12-25：跨会话结构化事件搜索 */
  searchAllEvents: (opts: {
    q: string;
    types?: string[];
    kinds?: Array<"message" | "tool">;
    surfaces?: Array<"current" | "shadowed" | "log-only">;
    moduleType?: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<{
    hits: Array<{
      seq: number;
      type: string;
      time: number;
      role?: string;
      toolName?: string;
      messageId?: string;
      surface: "current" | "shadowed" | "log-only";
      snippet: string;
      score: number;
      sessionId: string;
      sessionTitle?: string;
    }>;
    total: number;
    nextCursor?: string;
    revision?: string;
    staleCursor?: boolean;
    searchedSessions?: number;
    filteredSessions?: { archivedExcluded: number; moduleExcluded: number };
    truncated?: boolean;
    truncationReasons?: string[];
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchAllEvents",
      async () => {
        const params: Record<string, string> = { q: opts.q };
        if (opts.types?.length) params.types = opts.types.join(",");
        if (opts.kinds?.length) params.kinds = opts.kinds.join(",");
        if (opts.surfaces?.length) params.surface = opts.surfaces.join(",");
        if (opts.moduleType) params.moduleType = opts.moduleType;
        if (opts.includeArchived) params.includeArchived = "true";
        if (opts.limit !== undefined) params.limit = String(opts.limit);
        if (opts.cursor) params.cursor = opts.cursor;
        const res = await apiHttp.get<{
          hits: Array<{
            seq: number;
            type: string;
            time: number;
            role?: string;
            toolName?: string;
            messageId?: string;
            surface: "current" | "shadowed" | "log-only";
            snippet: string;
            score: number;
            sessionId: string;
            sessionTitle?: string;
          }>;
          total: number;
          nextCursor?: string;
          revision?: string;
          staleCursor?: boolean;
          searchedSessions?: number;
          filteredSessions?: {
            archivedExcluded: number;
            moduleExcluded: number;
          };
          truncated?: boolean;
          truncationReasons?: string[];
        }>(ENDPOINTS.session.allEventsSearch, { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "跨会话事件搜索失败",
          );
        }
        return res.data;
      },
    );
  },
};
