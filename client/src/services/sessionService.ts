import type {
  ApprovalMode,
  Message,
  MessageBlock,
  Session,
  SecurityTier,
  SecurityTierPreset,
  SessionPermissionMode,
  SessionSandboxPermissionLevel,
  SessionWorkspaceInfo,
} from "../types";
import { http as apiHttp } from "./httpClient";
import { normalizeMessageList } from "./sessionNormalize";
import { tryTauri, createMemorySessionService } from "./sessionTauriFallback";
import { ENDPOINTS } from "./endpoints";
import { createLogger } from "../utils/logger";
import { handleClientError } from "../utils/handleError";
import { getOTelTracing } from "../monitoring/otel";
import { setSessionCache } from "../stores/chat/chat-history.slice";
import { importLegacyMessages } from "../stores/chat/legacyMessageImporter";
import i18n from "../i18n";
import {
  SESSION_METADATA_CONFLICT_CODE,
  SessionMetadataConflictError,
} from "../utils/sessionMetadataConflict";

const logger = createLogger("sessionService");

// 是否已降级到内存模式（后端不可用时设为 true）
let _isUsingFallback = false;

// 2026-12-26：按查询条件缓存上次成功会话列表；HTTP/Tauri 同时不可用时回退缓存，
// 避免窗口期列表被清空；无缓存仍如实抛错（保持 F-01 语义）。
const sessionListCache = new Map<string, Session[]>();

export function resetSessionListCache(): void {
  sessionListCache.clear();
}

function sessionListCacheKey(opts?: {
  moduleType?: string;
  projectId?: string;
  includeArchived?: boolean;
  section?: string;
}): string {
  return JSON.stringify({
    moduleType: opts?.moduleType?.trim() ?? "",
    projectId: opts?.projectId?.trim() ?? "",
    includeArchived: opts?.includeArchived === true,
    section: opts?.section?.trim() ?? "",
  });
}

/** 获取当前是否处于降级模式 */
export function isUsingFallback(): boolean {
  return _isUsingFallback;
}

export {
  getSessionRuntimeStatus,
  stopSessionStream,
} from "./sessionRuntimeService";
export type { SessionRuntimeStatus } from "./sessionRuntimeService";

export type { SessionRoundSummary } from "./sessionContracts";
import type { SessionRoundSummary } from "./sessionContracts";
import { flattenSession } from "./sessionFlatten";
import { sessionAttachmentService } from "./sessionAttachmentService";
import { sessionInputQueueService } from "./sessionInputQueueService";

// ─── 消息列表规范化：收敛后端响应包装差异 ───
export {
  normalizeMessageList,
  normalizeEventsForReplay,
} from "./sessionNormalize";

const markMemoryFallback = () => {
  _isUsingFallback = true;
};

/**
 * 创建会话
 * @param title 会话标题
 * @param options 可选：绑定模型ID、工作空间ID
 */
export type { MessageSearchHit, MessageSearchMeta } from "./sessionContracts";
import type { MessageSearchHit, MessageSearchMeta } from "./sessionContracts";

export const sessionService = {
  /**
   * 列出会话。
   *
   * 2026-10-31（隔离缺陷 P2）：可选传入作用域 —— 后端 `applySessionScopeFilter`
   * 是唯一实现，`lite` / 非 `lite` 同口径。**不传 = 全量**（统计页、项目计数等
   * 依赖全量的调用方保持原行为）。
   */
  list: (opts?: {
    moduleType?: string;
    projectId?: string;
    includeArchived?: boolean;
    section?: string;
  }): Promise<Session[]> => {
    return getOTelTracing().asyncWrap("services:session:list", async () => {
      try {
        const params = new URLSearchParams();
        if (opts?.moduleType?.trim()) {
          params.set("moduleType", opts.moduleType.trim());
        }
        if (opts?.projectId?.trim()) {
          params.set("projectId", opts.projectId.trim());
        }
        if (opts?.includeArchived) {
          params.set("includeArchived", "true");
        }
        if (opts?.section?.trim()) {
          params.set("section", opts.section.trim());
        }
        const query = params.toString();
        const url = query
          ? `${ENDPOINTS.session.base}?${query}`
          : ENDPOINTS.session.base;
        const res = await apiHttp.get<Session[]>(url);
        if (res.ok) {
          _isUsingFallback = false;
          const mapped = (res.data ?? []).map(flattenSession);
          sessionListCache.set(sessionListCacheKey(opts), mapped);
          return mapped;
        }
        logger.warn("获取会话列表失败", { error: res.error });
      } catch (e) {
        handleClientError(e, { module: "services:session", action: "list" });
        // 网络错误，尝试降级
      }
      const result = await tryTauri<Session[]>("list_sessions");
      if (result) {
        const mapped = result.map(flattenSession);
        sessionListCache.set(sessionListCacheKey(opts), mapped);
        return mapped;
      }
      const cached = sessionListCache.get(sessionListCacheKey(opts));
      if (cached) {
        logger.warn("会话列表通道不可用，回退上次成功缓存", {
          count: cached.length,
        });
        return cached.slice();
      }
      // F-01：后端与 Tauri 均不可用时不返回假空列表——原实现静默降级到内存服务
      // （内存服务 list 恒为 []），被 loadChatSessions 视作"权威空列表"→ 当前会话被误清空
      // （标题回"请选择会话"、currentSessionId 被 persist 写盘，刷新也回不来）。
      // 与 switch/delete/rename 的"上抛"策略对齐：真失败即抛错，由调用方
      // （loadChatSessions catch 分支保留现有会话）处理，而非伪装成合法空列表。
      throw new Error(i18n.t("chat.sessionListFailed"));
    });
  },

  /**
   * P2-4（2026-12-07）：分页列出会话（仅列表首屏/加载更多使用）。
   *
   * 后端契约：`GET /v1/sessions?paginated=1&limit=N&offset=M` ⇒
   * `{ items, total, limit, offset }`；不传 `paginated=1` 时仍返回数组，
   * 既有调用方（统计页、项目计数等）行为不变。
   */
  listPage: (opts: {
    limit: number;
    offset: number;
    moduleType?: string;
    projectId?: string;
    section?: string;
  }): Promise<{ items: Session[]; total: number }> => {
    return getOTelTracing().asyncWrap("services:session:listPage", async () => {
      try {
        const params = new URLSearchParams();
        params.set("paginated", "1");
        params.set("limit", String(Math.max(1, Math.floor(opts.limit))));
        params.set("offset", String(Math.max(0, Math.floor(opts.offset))));
        if (opts.moduleType?.trim()) {
          params.set("moduleType", opts.moduleType.trim());
        }
        if (opts.projectId?.trim()) {
          params.set("projectId", opts.projectId.trim());
        }
        if (opts.section?.trim()) {
          params.set("section", opts.section.trim());
        }
        const res = await apiHttp.get<{
          items?: Session[];
          total?: number;
        }>(`${ENDPOINTS.session.base}?${params.toString()}`);
        if (res.ok) {
          _isUsingFallback = false;
          const data = res.data as unknown;
          // 兼容旧后端：未识别 paginated=1 时仍返回数组 ⇒ 本地切片
          if (Array.isArray(data)) {
            const all = (data as Session[]).map(flattenSession);
            const offset = Math.max(0, Math.floor(opts.offset));
            return {
              items: all.slice(offset, offset + Math.max(1, opts.limit)),
              total: all.length,
            };
          }
          const page = data as { items?: Session[]; total?: number } | null;
          const items = (page?.items ?? []).map(flattenSession);
          return { items, total: page?.total ?? items.length };
        }
        logger.warn("获取会话分页失败", { error: res.error });
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "listPage",
        });
      }
      // Tauri 降级：无分页接口 ⇒ 全量拉取后本地切片（语义与后端一致）
      const result = await tryTauri<Session[]>("list_sessions");
      if (result) {
        const all = result.map(flattenSession);
        const offset = Math.max(0, Math.floor(opts.offset));
        return {
          items: all.slice(offset, offset + Math.max(1, opts.limit)),
          total: all.length,
        };
      }
      throw new Error(i18n.t("chat.sessionListFailed"));
    });
  },

  /**
   * 全文搜索历史消息（后端 FTS5 倒排索引）
   * 2026-09-18：全局搜索"搜不到历史消息"根因是只过滤会话标题，
   * 未调用后端消息全文搜索；此方法接入 /v1/sessions/messages/search。
   */
  searchMessages: (
    q: string,
    limit?: number,
    opts?: { moduleType?: string },
  ): Promise<MessageSearchHit[]> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchMessages",
      async () => {
        const params = new URLSearchParams({ q });
        if (limit) params.set("limit", String(limit));
        // N-66：作用域下推 —— 仅侧栏传（当前模块）；全局搜索不传 ⇒ 保持跨模块语义
        if (opts?.moduleType) params.set("moduleType", opts.moduleType);
        const res = await apiHttp.get<MessageSearchHit[]>(
          `${ENDPOINTS.session.messagesSearch}?${params.toString()}`,
        );
        if (res.ok) return res.data ?? [];
        throw new Error(
          res.error?.message ?? i18n.t("chat.searchMessagesFailed"),
        );
      },
    );
  },

  /**
   * 全文搜索历史消息（带元信息）
   * 2026-12-07：`meta=1` ⇒ 后端返回 `{results, meta}`，UI 可提示“部分结果”。
   */
  searchMessagesWithMeta: (
    q: string,
    limit?: number,
    opts?: { moduleType?: string },
  ): Promise<{ results: MessageSearchHit[]; meta: MessageSearchMeta }> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchMessagesWithMeta",
      async () => {
        const params = new URLSearchParams({ q, meta: "1" });
        if (limit) params.set("limit", String(limit));
        if (opts?.moduleType) params.set("moduleType", opts.moduleType);
        const res = await apiHttp.get<{
          results: MessageSearchHit[];
          meta: MessageSearchMeta;
        }>(`${ENDPOINTS.session.messagesSearch}?${params.toString()}`);
        if (res.ok) {
          return (
            res.data ?? {
              results: [],
              meta: { skippedShards: 0, timedOut: false },
            }
          );
        }
        throw new Error(
          res.error?.message ?? i18n.t("chat.searchMessagesFailed"),
        );
      },
    );
  },

  create: (
    title: string,
    options?: {
      modelId?: string;
      workspaceId?: string;
      workspacePath?: string;
      moduleType?: string;
      projectId?: string;
      /** Plan/Do 工作模式（Phase 0.E：创建时即写入 metadata.workMode） */
      workMode?: "plan" | "do";
      temporary?: boolean;
    },
  ): Promise<Session> => {
    return getOTelTracing().asyncWrap(
      "services:session:createSession",
      async () => {
        try {
          const body: Record<string, unknown> = { title };
          if (options?.modelId) body.model = options.modelId;
          if (options?.workspaceId) body.workspaceId = options.workspaceId;
          if (options?.workspacePath)
            body.workspace_path = options.workspacePath;
          if (options?.moduleType) body.moduleType = options.moduleType;
          if (options?.projectId) body.projectId = options.projectId;
          if (options?.workMode) body.work_mode = options.workMode;
          // A1 临时对话：temporary=true 透传（后端写入 metadata 持久化标记）
          if (options?.temporary === true) body.temporary = true;
          const res = await apiHttp.post<Session>(ENDPOINTS.session.base, body);
          if (res.ok) {
            _isUsingFallback = false;
            return flattenSession(res.data as Session);
          }
          logger.warn("创建会话失败", { error: res.error });
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "create",
          });
          // 网络错误
        }
        const result = await tryTauri<Session>("create_session", { title });
        if (result) return flattenSession(result);
        // W1 修复：HTTP 与 Tauri 均不可用时，原实现返回内存假会话（id 为 local-*，
        // list() 返回空、刷新即失，UI 却显示"创建成功"——静默假成功）。
        // 改为显式抛错，由调用方展示失败（对齐 switch() 的 N1 404 上抛语义）。
        throw new Error(i18n.t("chat.createSessionUnavailable"));
      },
    );
  },

  /**
   * D3（2026-08-24）：事件级 fork——复制源会话事件前缀生成分支会话
   * @param sourceId 源会话 ID
   * @param options boundary（缺省 = 源 tailSeq，fork 全量历史）、childTitle、
   *   truncateBeforeMessageId（2026-10-16：「编辑并另存为分支」只保留该消息**之前**的
   *   历史；边界由后端在源会话事件上解析，`boundary` 解析为 0 时子会话为零种子）
   * @returns 子会话 + 复制边界与数量；open turn / 无效 boundary / 截断目标不在事件日志
   *   时后端 400 → 抛错
   */
  forkSession: (
    sourceId: string,
    options?: {
      boundary?: number;
      childTitle?: string;
      truncateBeforeMessageId?: string;
    },
  ): Promise<{ session: Session; boundary: number; copied: number }> => {
    return getOTelTracing().asyncWrap(
      "services:session:forkSession",
      async () => {
        const body: Record<string, unknown> = {};
        if (options?.boundary !== undefined) body.boundary = options.boundary;
        if (options?.childTitle !== undefined)
          body.childTitle = options.childTitle;
        if (options?.truncateBeforeMessageId !== undefined)
          body.truncateBeforeMessageId = options.truncateBeforeMessageId;
        const res = await apiHttp.post<{
          session: Session;
          boundary: number;
          copied: number;
        }>(ENDPOINTS.session.fork(sourceId), body);
        if (!res.ok) {
          const msg = (res.data as { error?: { message?: string } } | null)
            ?.error?.message;
          throw new Error(msg ?? i18n.t("chat.branchCreateFailed"));
        }
        return {
          session: flattenSession(res.data?.session as Session),
          boundary: res.data?.boundary ?? 0,
          copied: res.data?.copied ?? 0,
        };
      },
    );
  },

  /** 2026-12-25：会话读取切面 opening 快照（observation + liveTurnSnapshot） */
  getObservation: (sessionId: string): Promise<unknown> => {
    return getOTelTracing().asyncWrap(
      "services:session:observation",
      async () => {
        const res = await apiHttp.get<unknown>(
          ENDPOINTS.session.observation(sessionId),
        );
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : i18n.t("chat.sessionObservationFailed"),
          );
        }
        return res.data;
      },
    );
  },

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
    return getOTelTracing().asyncWrap(
      "services:session:timeline",
      async () => {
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
      },
    );
  },

  /** 2026-12-25：全日志 turn outline */
  getTurnOutline: (
    sessionId: string,
    limit?: number,
  ): Promise<{
    turns: Array<{
      turnIndex: number;
      turnId?: string;
      startSeq: number;
      endSeq: number | null;
      status: "open" | "settled";
      userPreview: string;
      assistantPreview: string;
      metadata?: {
        files: string[];
        agents: string[];
        attachments: string[];
        mcpTools: string[];
        webSearches: number;
        toolCount: number;
      };
    }>;
    totalTurns: number;
    lastSeq: number;
    eventRevision: string;
    hasMore?: boolean;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:turnOutline",
      async () => {
        const params: Record<string, string> = {};
        if (limit !== undefined) params.limit = String(limit);
        const res = await apiHttp.get<{
          turns: Array<{
            turnIndex: number;
            turnId?: string;
            startSeq: number;
            endSeq: number | null;
            status: "open" | "settled";
            userPreview: string;
            assistantPreview: string;
            metadata?: {
              files: string[];
              agents: string[];
              attachments: string[];
              mcpTools: string[];
              webSearches: number;
              toolCount: number;
            };
          }>;
          totalTurns: number;
          lastSeq: number;
          eventRevision: string;
          hasMore?: boolean;
        }>(ENDPOINTS.session.turnOutline(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : i18n.t("chat.sessionTurnOutlineFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：全日志结构化事件搜索 */
  searchEvents: (
    sessionId: string,
    opts: {
      q: string;
      types?: string[];
      kinds?: Array<"message" | "tool">;
      surfaces?: Array<"current" | "shadowed" | "log-only">;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{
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
    }>;
    total: number;
    nextCursor?: string;
    eventRevision: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchEvents",
      async () => {
        const params: Record<string, string> = { q: opts.q };
        if (opts.types?.length) params.types = opts.types.join(",");
        if (opts.kinds?.length) params.kinds = opts.kinds.join(",");
        if (opts.surfaces?.length) params.surface = opts.surfaces.join(",");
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
          }>;
          total: number;
          nextCursor?: string;
          eventRevision: string;
        }>(ENDPOINTS.session.eventsSearch(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : i18n.t("chat.sessionEventSearchFailed"),
          );
        }
        return res.data;
      },
    );
  },

  ...sessionAttachmentService,

  /** 2026-12-27 Issue #720（对标 DSH sessionTitle.refresh）：显式重新生成会话标题 */
  generateTitle: (
    sessionId: string,
    userMessage: string,
    assistantResponse: string,
  ): Promise<string | null> => {
    return getOTelTracing().asyncWrap(
      "services:session:generateTitle",
      async () => {
        const res = await apiHttp.post<{
          success: boolean;
          title: string | null;
        }>(ENDPOINTS.session.generateTitle(sessionId), {
          userMessage,
          assistantResponse,
        });
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.titleRefreshFailed"),
          );
        }
        return res.data.title ?? null;
      },
    );
  },

  /** 2026-12-26：从源会话创建 sidechat 侧会话（sideChat 标记，主侧栏默认隐藏） */
  createSideChatSession: (
    sourceId: string,
    childTitle?: string,
    titlePrefix?: string,
  ): Promise<{
    success: boolean;
    sessionId: string;
    boundary?: number;
    copied?: number;
    sideChat: true;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:createSideChat",
      async () => {
        const res = await apiHttp.post<{
          success: boolean;
          sessionId: string;
          boundary?: number;
          copied?: number;
          sideChat: true;
        }>(
          ENDPOINTS.session.sideChat(sourceId),
          {
            ...(childTitle ? { childTitle } : {}),
            ...(titlePrefix ? { titlePrefix } : {}),
          },
        );
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.createSideChatFailed"),
          );
        }
        return res.data;
      },
    );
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
          throw new Error(
            res.error?.message || "归档未使用侧会话失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26：导出会话遥测（JSON；默认脱敏、不含消息正文/工具载荷） */
  getSessionTelemetry: (
    sessionId: string,
    opts?: { redact?: boolean },
  ): Promise<{
    version: 1;
    sessionId: string;
    title?: string;
    disclosure: {
      includesMessageContent: false;
      includesToolPayloads: false;
      redacted: boolean;
      redactionCount: number;
      recordCount: number;
      generatedAt: number;
      formatVersion: 1;
    };
    records: Array<Record<string, unknown>>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:telemetry",
      async () => {
        const params: Record<string, string> = { format: "json" };
        if (opts?.redact === false) params.redact = "0";
        const res = await apiHttp.get<{
          version: 1;
          sessionId: string;
          title?: string;
          disclosure: {
            includesMessageContent: false;
            includesToolPayloads: false;
            redacted: boolean;
            redactionCount: number;
            recordCount: number;
            generatedAt: number;
            formatVersion: 1;
          };
          records: Array<Record<string, unknown>>;
        }>(ENDPOINTS.session.sessionTelemetry(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.sessionTelemetryFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26：扫描外部 Agent 会话 JSONL 候选（Codex detect 对齐） */
  discoverExternalSessions: (
    root: string,
    opts?: { limit?: number },
  ): Promise<{
    roots: string[];
    candidates: Array<{
      sourcePath: string;
      fileName: string;
      size: number;
      mtimeMs: number;
      contentHash: string;
      title?: string;
      messageCount: number;
      skippedLines: number;
      alreadyImported: boolean;
    }>;
    scannedFiles: number;
    matchedFiles: number;
    truncated: boolean;
    skippedInvalid: number;
    skippedTooLarge: number;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:discoverExternal",
      async () => {
        const params: Record<string, string> = { root };
        if (opts?.limit !== undefined) params.limit = String(opts.limit);
        const res = await apiHttp.get<{
          roots: string[];
          candidates: Array<{
            sourcePath: string;
            fileName: string;
            size: number;
            mtimeMs: number;
            contentHash: string;
            title?: string;
            messageCount: number;
            skippedLines: number;
            alreadyImported: boolean;
          }>;
          scannedFiles: number;
          matchedFiles: number;
          truncated: boolean;
          skippedInvalid: number;
          skippedTooLarge: number;
        }>(ENDPOINTS.session.importExternalCandidates, { params });
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.discoverExternalSessionsFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：导入外部 Agent 会话 JSONL（sourcePath/content 二选一；ledger 幂等） */
  importExternalSession: (input: {
    sourcePath?: string;
    content?: string;
    title?: string;
    cwd?: string;
  }): Promise<{
    created: boolean;
    skipped: boolean;
    reason?: string;
    sessionId?: string;
    title?: string;
    importedCount?: number;
    eventCount?: number;
    skippedLines?: number;
    cwd?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:importExternal",
      async () => {
        const res = await apiHttp.post<{
          created: boolean;
          skipped: boolean;
          reason?: string;
          sessionId?: string;
          title?: string;
          importedCount?: number;
          eventCount?: number;
          skippedLines?: number;
          cwd?: string;
        }>(ENDPOINTS.session.importExternalSession, input);
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.importExternalSessionFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：崩溃恢复候选列表（含策略决策） */
  listRecoveryCandidates: (): Promise<{
    candidates: Array<{
      sessionId: string;
      title?: string;
      checkpointId: string;
      checkpointCreatedAt: number;
      phase: string;
      stopType: string;
      age: number;
      mode: "resume" | "ask" | "off";
      attempts: number;
      settled: boolean;
      pendingApprovals?: number;
      decision: { action: "resume" | "ask" | "skip"; reason: string };
    }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:recoveryCandidates",
      async () => {
        const res = await apiHttp.get<{
          candidates: Array<{
            sessionId: string;
            title?: string;
            checkpointId: string;
            checkpointCreatedAt: number;
            phase: string;
            stopType: string;
            age: number;
            mode: "resume" | "ask" | "off";
            attempts: number;
            settled: boolean;
            pendingApprovals?: number;
            decision: { action: "resume" | "ask" | "skip"; reason: string };
          }>;
        }>(ENDPOINTS.session.recoveryCandidates);
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.recoveryCandidatesFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：人工设置恢复策略/重置崩溃循环计数/标记已收尾 */
  setRecoveryDecision: (
    sessionId: string,
    input: {
      mode?: "resume" | "ask" | "off";
      resetAttempts?: boolean;
      settled?: boolean;
      expectedMetadataRevision?: number;
    },
  ): Promise<{
    ok: boolean;
    sessionId: string;
    state: {
      mode: "resume" | "ask" | "off";
      attempts: number;
      lastAttemptAt?: number;
      settled: boolean;
    };
    metadataRevision: number;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:recoveryDecision",
      async () => {
        const res = await apiHttp.post<{
          ok: boolean;
          sessionId: string;
          state: {
            mode: "resume" | "ask" | "off";
            attempts: number;
            lastAttemptAt?: number;
            settled: boolean;
          };
          metadataRevision: number;
        }>(ENDPOINTS.session.recoveryDecision(sessionId), input);
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.recoveryDecisionFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-26：会话内 occurrence 级查找（匹配区间 + turn/message 锚点） */
  searchSessionOccurrences: (
    sessionId: string,
    opts: {
      q: string;
      limit?: number;
      cursor?: string;
      caseSensitive?: boolean;
    },
  ): Promise<{
    occurrences: Array<{
      seq: number;
      role: "user" | "assistant";
      messageId?: string;
      turnId?: string;
      occurrenceIndex: number;
      snippet: string;
      snippetMatchRange: { start: number; end: number };
    }>;
    total: number;
    nextCursor?: string;
    eventRevision: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchOccurrences",
      async () => {
        const params: Record<string, string> = { q: opts.q };
        if (opts.limit !== undefined) params.limit = String(opts.limit);
        if (opts.cursor) params.cursor = opts.cursor;
        if (opts.caseSensitive) params.caseSensitive = "true";
        const res = await apiHttp.get<{
          occurrences: Array<{
            seq: number;
            role: "user" | "assistant";
            messageId?: string;
            turnId?: string;
            occurrenceIndex: number;
            snippet: string;
            snippetMatchRange: { start: number; end: number };
          }>;
          total: number;
          nextCursor?: string;
          eventRevision: string;
        }>(ENDPOINTS.session.searchOccurrences(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.occurrenceSearchFailed"),
          );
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
    return getOTelTracing().asyncWrap("services:session:listTrash", async () => {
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
    });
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

  /** 2026-12-25：turn 级就地回退（append-only 区间替换，旧事件保留） */
  revertSessionToTurn: (
    sessionId: string,
    target: { beforeTurnId?: string; beforeTurnIndex?: number },
  ): Promise<{
    ok: boolean;
    sessionId: string;
    boundary: number;
    removedFromSeq: number;
    removedToSeq: number;
    removedEventCount: number;
    eventRevision?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:revertTurn",
      async () => {
        const res = await apiHttp.post<{
          ok: boolean;
          sessionId: string;
          boundary: number;
          removedFromSeq: number;
          removedToSeq: number;
          removedEventCount: number;
          eventRevision?: string;
        }>(ENDPOINTS.session.revertTurn(sessionId), target);
        if (!res.ok || !res.data) {
          throw new Error(
            res.error?.message || i18n.t("chat.revertTurnFailed"),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：服务端脱敏转录 Markdown 导出（blob 响应） */
  exportTranscriptMarkdown: (
    sessionId: string,
    opts?: { redact?: boolean },
  ): Promise<Blob> => {
    return getOTelTracing().asyncWrap(
      "services:session:exportTranscriptMarkdown",
      async () => {
        const params: Record<string, string> = { format: "md" };
        if (opts?.redact === false) params.redact = "0";
        const res = await apiHttp.get<Blob>(
          ENDPOINTS.session.exportTranscript(sessionId),
          { params, responseType: "blob" },
        );
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "导出会话转录失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：已注册会话投影元信息 */
  listSessionProjections: (
    sessionId: string,
  ): Promise<{
    projections: Array<{ key: string; stateVersion: number }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:listSessionProjections",
      async () => {
        const res = await apiHttp.get<{
          projections: Array<{ key: string; stateVersion: number }>;
        }>(ENDPOINTS.session.sessionProjections(sessionId));
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "读取会话投影列表失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：按事件 revision 派生指定会话投影 */
  getSessionProjection: <T = unknown>(
    sessionId: string,
    key: string,
  ): Promise<{
    key: string;
    stateVersion: number;
    eventRevision: string;
    value: T;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:getSessionProjection",
      async () => {
        const res = await apiHttp.get<{
          key: string;
          stateVersion: number;
          eventRevision: string;
          value: T;
        }>(ENDPOINTS.session.sessionProjection(sessionId, key));
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "派生会话投影失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：跨会话引用只读上下文（脱敏 + 预算裁剪） */
  getSessionReferenceContext: (
    ids: string[],
    opts?: { maxMessages?: number; maxChars?: number; maxTokens?: number },
  ): Promise<{
    references: Array<{
      sessionId: string;
      label: string;
      exists: boolean;
      archived: boolean;
      messageCount: number;
      messages: Array<{ role: string; content: string }>;
      truncated: boolean;
    }>;
    text: string;
    truncated: boolean;
    tokenTruncated: boolean;
    estimatedTokens: number;
    byteLength: number;
    redactedCount: number;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:getSessionReferenceContext",
      async () => {
        const params: Record<string, string> = { ids: ids.join(",") };
        if (opts?.maxMessages !== undefined) {
          params.maxMessages = String(opts.maxMessages);
        }
        if (opts?.maxChars !== undefined) {
          params.maxChars = String(opts.maxChars);
        }
        if (opts?.maxTokens !== undefined) {
          params.maxTokens = String(opts.maxTokens);
        }
        const res = await apiHttp.get<{
          references: Array<{
            sessionId: string;
            label: string;
            exists: boolean;
            archived: boolean;
            messageCount: number;
            messages: Array<{ role: string; content: string }>;
            truncated: boolean;
          }>;
          text: string;
          truncated: boolean;
          tokenTruncated: boolean;
          estimatedTokens: number;
          byteLength: number;
          redactedCount: number;
        }>(ENDPOINTS.session.sessionReferenceContext, { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "构建会话引用上下文失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：设置/清除会话分区（section；空值清除；支持乐观并发） */
  updateSection: async (
    sessionId: string,
    section: string | null,
    expectedMetadataRevision?: number,
  ): Promise<void> => {
    const res = await apiHttp.patch(ENDPOINTS.session.meta(sessionId), {
      section,
      ...(expectedMetadataRevision !== undefined
        ? { expectedMetadataRevision }
        : {}),
    });
    if (!res.ok) {
      const payload = res.error?.payload as
        | {
            error?: {
              code?: unknown;
              message?: unknown;
              currentRevision?: unknown;
            };
          }
        | undefined;
      if (
        res.error?.code === 409 &&
        payload?.error?.code === SESSION_METADATA_CONFLICT_CODE
      ) {
        throw new SessionMetadataConflictError(
          typeof payload.error.message === "string"
            ? payload.error.message
            : "会话元数据已被其他写入修改",
          typeof payload.error.currentRevision === "number"
            ? payload.error.currentRevision
            : undefined,
        );
      }
      throw new Error(
        res.error?.message || i18n.t("chat.updateSectionFailed"),
      );
    }
  },

  /** 2026-12-25：批量应用/清除分区（逐会话调用 updateSection，汇总失败） */
  batchUpdateSection: (
    ids: string[],
    section: string | null,
    expectedRevisions?: Record<string, number>,
  ): Promise<{
    updated: number;
    failed: Array<{ id: string; error: string }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:batchUpdateSection",
      async () => {
        const { applySectionBatch } =
          await import("../utils/sessionSectionBatch");
        return applySectionBatch(ids, section, (id, next) =>
          sessionService.updateSection(id, next, expectedRevisions?.[id]),
        );
      },
    );
  },

  /** 2026-12-25：解析跨会话引用目标（存在性/标题/归档状态） */
  resolveSessionReferences: (
    ids: string[],
  ): Promise<{
    references: Array<{
      sessionId: string;
      exists: boolean;
      label: string;
      title?: string;
      archived: boolean;
      moduleType?: string;
    }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:resolveSessionReferences",
      async () => {
        const res = await apiHttp.get<{
          references: Array<{
            sessionId: string;
            exists: boolean;
            label: string;
            title?: string;
            archived: boolean;
            moduleType?: string;
          }>;
        }>(ENDPOINTS.session.resolveSessionReferences, {
          params: { ids: ids.join(",") },
        });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "解析会话引用失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：会话全日志遥测统计（token/缓存/错误/耗时） */
  getSessionStats: (
    sessionId: string,
  ): Promise<{
    messageCount: number;
    userMessageCount: number;
    assistantMessageCount: number;
    turnCount: number;
    toolCallCount: number;
    toolResultCount: number;
    compactionCount: number;
    eventCount: number;
    turns: number;
    steps: number;
    toolCalls: number;
    llmRequests: number;
    llmWallMs: number;
    toolWallMs: number;
    firstTokenMs?: number;
    decodeMs?: number;
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalTokens: number;
    llmErrorCount: number;
    llmAbortedCount: number;
    toolErrorCount: number;
    modelBreakdown?: Record<
      string,
      {
        llmRequests: number;
        llmWallMs: number;
        promptTokens: number;
        completionTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
        totalTokens: number;
        llmErrorCount: number;
        llmAbortedCount: number;
      }
    >;
    lastSeq: number;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:getSessionStats",
      async () => {
        const res = await apiHttp.get<{
          messageCount: number;
          userMessageCount: number;
          assistantMessageCount: number;
          turnCount: number;
          toolCallCount: number;
          toolResultCount: number;
          compactionCount: number;
          eventCount: number;
          turns: number;
          steps: number;
          toolCalls: number;
          llmRequests: number;
          llmWallMs: number;
          toolWallMs: number;
          firstTokenMs?: number;
          decodeMs?: number;
          promptTokens: number;
          completionTokens: number;
          cacheReadTokens: number;
          cacheCreationTokens: number;
          totalTokens: number;
          llmErrorCount: number;
          llmAbortedCount: number;
          toolErrorCount: number;
          modelBreakdown?: Record<
            string,
            {
              llmRequests: number;
              llmWallMs: number;
              promptTokens: number;
              completionTokens: number;
              cacheReadTokens: number;
              cacheCreationTokens: number;
              totalTokens: number;
              llmErrorCount: number;
              llmAbortedCount: number;
            }
          >;
          lastSeq: number;
        }>(ENDPOINTS.session.stats(sessionId));
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "获取会话统计失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：服务端转录导出（json 便于客户端直接消费；md 由服务端文本接口提供） */
  exportTranscriptJson: (
    sessionId: string,
    opts?: { redact?: boolean },
  ): Promise<{
    sessionId: string;
    title: string;
    exportedAt: number;
    messageCount: number;
    messages: Array<{ role: string; content: string }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:exportTranscript",
      async () => {
        const params: Record<string, string> = { format: "json" };
        if (opts?.redact === false) params.redact = "0";
        const res = await apiHttp.get<{
          sessionId: string;
          title: string;
          exportedAt: number;
          messageCount: number;
          messages: Array<{ role: string; content: string }>;
        }>(ENDPOINTS.session.exportTranscript(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "导出会话转录失败",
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
        if (opts.surfaces?.length) params.set("surface", opts.surfaces.join(","));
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
                  filteredSessions:
                    payload.filteredSessions as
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

  /** 2026-12-25：会话读状态 */
  getReadState: (
    sessionId: string,
  ): Promise<{
    sessionId: string;
    lastReadSeq: number;
    lastReadAt?: number;
    lastSeq: number;
    hasUnread: boolean;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:readState",
      async () => {
        const res = await apiHttp.get<{
          sessionId: string;
          lastReadSeq: number;
          lastReadAt?: number;
          lastSeq: number;
          hasUnread: boolean;
        }>(ENDPOINTS.session.readState(sessionId));
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : i18n.t("chat.sessionReadStateGetFailed"),
          );
        }
        return res.data;
      },
    );
  },

  markRead: (
    sessionId: string,
    lastReadSeq?: number,
  ): Promise<{
    sessionId: string;
    lastReadSeq: number;
    lastReadAt?: number;
    lastSeq: number;
    hasUnread: boolean;
  }> => {
    return getOTelTracing().asyncWrap("services:session:markRead", async () => {
      const body: Record<string, unknown> = {};
      if (lastReadSeq !== undefined) body.lastReadSeq = lastReadSeq;
      const res = await apiHttp.post<{
        sessionId: string;
        lastReadSeq: number;
        lastReadAt?: number;
        lastSeq: number;
        hasUnread: boolean;
      }>(ENDPOINTS.session.readState(sessionId), body);
      if (!res.ok || !res.data) {
        throw new Error(
          typeof res.error === "string" && res.error
            ? res.error
            : i18n.t("chat.sessionReadStateUpdateFailed"),
        );
      }
      return res.data;
    });
  },

  /** 2026-12-25：归档/取消归档（不删除事件与子会话） */
  archive: (sessionId: string): Promise<{ ok: boolean }> => {
    return getOTelTracing().asyncWrap("services:session:archive", async () => {
      const res = await apiHttp.post<{ ok: boolean }>(
        ENDPOINTS.session.archive(sessionId),
        {},
      );
      if (!res.ok)
        throw new Error(
          typeof res.error === "string" && res.error
            ? res.error
            : i18n.t("chat.sessionArchiveFailed"),
        );
      return res.data ?? { ok: true };
    });
  },

  unarchive: (sessionId: string): Promise<{ ok: boolean }> => {
    return getOTelTracing().asyncWrap(
      "services:session:unarchive",
      async () => {
        const res = await apiHttp.post<{ ok: boolean }>(
          ENDPOINTS.session.unarchive(sessionId),
          {},
        );
        if (!res.ok)
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : i18n.t("chat.sessionUnarchiveFailed"),
          );
        return res.data ?? { ok: true };
      },
    );
  },

  getLineage: (
    sessionId: string,
  ): Promise<{
    sessionId: string;
    parentSessionId?: string;
    seedLength?: number;
    ancestors: Array<{ id: string; title?: string }>;
    children: Array<{ id: string; title?: string }>;
  }> => {
    return getOTelTracing().asyncWrap("services:session:lineage", async () => {
      const res = await apiHttp.get<{
        sessionId: string;
        parentSessionId?: string;
        seedLength?: number;
        ancestors: Array<{ id: string; title?: string }>;
        children: Array<{ id: string; title?: string }>;
      }>(ENDPOINTS.session.lineage(sessionId));
      if (!res.ok || !res.data) {
        throw new Error(
          typeof res.error === "string" && res.error
            ? res.error
            : i18n.t("chat.sessionLineageFailed"),
        );
      }
      return res.data;
    });
  },

  ...sessionInputQueueService,

  switch: (id: string): Promise<Session> => {
    return getOTelTracing().asyncWrap(
      "services:session:switchSession",
      async () => {
        try {
          const res = await apiHttp.post<Session>(
            ENDPOINTS.session.switchById(id),
          );
          if (res.ok) {
            _isUsingFallback = false;
            return flattenSession(res.data as Session);
          }
          // N1 修复：404 = 会话不存在（后端 P2-3 已改为显式 404，不再静默重建空会话）。
          // 原实现静默降级到内存假会话（title:"恢复的会话"），switchChatSession 无
          // 假会话检测 → 空壳会话"复活"。404 直接抛出，由调用方清理残留并切换。
          // #10 修复：与 delete/rename 统一为 status>=400 上抛——原实现仅 404 上抛，
          // HTTP 500 等业务失败仍降级到内存假会话，switchChatSession 用它覆盖标题并
          // set currentSessionId，制造"切换成功"假象。
          const status = res.error?.code ?? 500;
          logger.warn("切换会话失败（后端明确错误，不再降级）", {
            id,
            error: res.error,
          });
          if (status >= 400) {
            const err = new Error(
              i18n.t("chat.switchSessionFailed", {
                message: res.error?.message ?? `HTTP ${status}`,
              }),
            );
            (err as unknown as Record<string, unknown>).statusCode = status;
            throw err;
          }
        } catch (e) {
          // 业务错误（带 statusCode）直接上抛（不做 Tauri/内存降级）
          if ((e as { statusCode?: number })?.statusCode) throw e;
          handleClientError(e, {
            module: "services:session",
            action: "switch",
          });
          // 网络错误
        }
        const result = await tryTauri<Session>("switch_session", { id });
        if (result) return flattenSession(result);
        return createMemorySessionService(markMemoryFallback).switch(id);
      },
    );
  },

  delete: (id: string): Promise<void> => {
    return getOTelTracing().asyncWrap(
      "services:session:deleteSession",
      async () => {
        try {
          const res = await apiHttp.delete<void>(ENDPOINTS.session.byId(id));
          if (res.ok) {
            _isUsingFallback = false;
            return;
          }
          // R1 修复（复查闭环 BUG-3）：后端明确失败（5xx）时抛错、不做降级——
          // BUG-3 后端已改为持久化删除失败返回 500，若前端仍静默降级成功，
          // deleteChatSession 会清理本地记录 → 用户看到删除成功但磁盘残留，
          // 刷新后会话"复活"（BUG-3 想消灭的场景依然存在）。
          // 与 switch 的 N1（404 抛错）同思路：明确业务错误上抛，仅纯网络错误
          // （fetch 抛出进 catch）才尝试 Tauri/内存降级。
          const status = res.error?.code ?? 500;
          logger.warn("删除会话失败（后端明确错误，不再降级）", {
            id,
            error: res.error,
          });
          // P3 修复（2026-08-14 排查）：status >= 400 上抛——原实现仅覆盖 5xx，
          // 404（会话不存在）仍走 Tauri/内存降级 →「假删除成功」残留（R1 只覆盖 5xx）。
          // 404 与 switch 的 N1 一致：明确业务错误上抛，由调用方清理残留并切换。
          if (status >= 400) {
            const err = new Error(
              `删除会话失败: ${res.error?.message ?? `HTTP ${status}`}`,
            );
            (err as unknown as Record<string, unknown>).statusCode = status;
            throw err;
          }
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "delete",
          });
          // 纯网络错误（fetch 抛出）→ 尝试 Tauri/内存降级；业务错误（5xx）直接上抛
          if ((e as { statusCode?: number })?.statusCode) throw e;
          // 网络错误
        }
        const result = await tryTauri<void>("delete_session", { id });
        if (result !== null) return;
        return createMemorySessionService(markMemoryFallback).delete(id);
      },
    );
  },

  rename: (id: string, title: string): Promise<void> => {
    return getOTelTracing().asyncWrap(
      "services:session:renameSession",
      async () => {
        // 排查日志：rename 全链路（开始/后端成功/业务失败/网络降级），
        // 与 switchChatSession 的"①开始/✅完成"风格对齐
        logger.info("rename:①开始", { id, title });
        try {
          const res = await apiHttp.put<void>(ENDPOINTS.session.byId(id), {
            title,
          });
          if (res.ok) {
            _isUsingFallback = false;
            logger.info("rename:✅后端重命名成功", { id });
            return;
          }
          // L6 修复（会话系统排查 2026-08-13）：后端明确失败（4xx/5xx）时抛带
          // statusCode 的错误并上抛，不做 Tauri/内存降级——与 delete 的 R1 修复、
          // switch 的 N1 修复策略一致。原实现所有错误都降级到内存 fallback，
          // 重命名失败被"假成功"吞掉（内存改了、刷新丢），用户无法感知后端失败。
          const status = res.error?.code ?? 500;
          logger.warn("rename:❌后端明确失败（业务错误，不再降级）", {
            id,
            title,
            status,
            error: res.error,
          });
          const err = new Error(
            i18n.t("chat.renameSessionFailed", {
              message: res.error?.message ?? `HTTP ${status}`,
            }),
          );
          (err as unknown as Record<string, unknown>).statusCode = status;
          throw err;
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "rename",
          });
          // 业务错误（带 statusCode）直接上抛；仅纯网络错误（fetch 抛出）降级
          if ((e as { statusCode?: number })?.statusCode) throw e;
          // 网络错误路径：先尝试 Tauri fallback，再内存 fallback
          logger.warn("rename:网络错误，尝试 Tauri 降级", {
            id,
            title,
            error: e instanceof Error ? e.message : String(e),
          });
          const result = await tryTauri<void>("rename_session", { id, title });
          if (result !== null) {
            logger.info("rename:✅Tauri 降级成功", { id });
            return;
          }
          // 内存 fallback（与 delete/switch 一致）
          logger.warn("rename:Tauri 不可用，降级内存模式（重启后不生效）", {
            id,
          });
          return createMemorySessionService(markMemoryFallback).rename(
            id,
            title,
          );
        }
      },
    );
  },

  /**
   * M1-T1.3（2026-08-31）：会话置顶/取消置顶——PATCH meta（pinned-only 更新
   * 后端不 touch updatedAt，列表不会因置顶操作重排）
   */
  setPinned: (id: string, pinned: boolean): Promise<void> => {
    return getOTelTracing().asyncWrap(
      "services:session:setPinned",
      async () => {
        const res = await apiHttp.patch<void>(ENDPOINTS.session.meta(id), {
          pinned,
        });
        if (!res.ok) {
          const status = res.error?.code ?? 500;
          const err = new Error(
            `置顶会话失败: ${res.error?.message ?? `HTTP ${status}`}`,
          );
          (err as unknown as Record<string, unknown>).statusCode = status;
          throw err;
        }
        _isUsingFallback = false;
      },
    );
  },

  getCurrent: async (): Promise<Session | null> => {
    try {
      const res = await apiHttp.get<Session | null>(ENDPOINTS.session.current);
      if (res.ok) {
        _isUsingFallback = false;
        return flattenSession(res.data as Session | null);
      }
      logger.warn("获取当前会话失败", { error: res.error });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "getCurrent",
      });
      // 网络错误
    }
    const result = await tryTauri<Session | null>("get_current_session");
    if (result !== null) return flattenSession(result);
    return createMemorySessionService(markMemoryFallback).getCurrent();
  },

  get: async (id: string): Promise<Session | null> => {
    try {
      const res = await apiHttp.get<Session>(ENDPOINTS.session.byId(id));
      if (res.ok) {
        _isUsingFallback = false;
        return flattenSession(res.data as Session);
      }
      logger.warn("获取会话失败", { id, error: res.error });
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "get" });
      // 网络错误
    }
    const result = await tryTauri<Session | null>("get_session", { id });
    if (result !== null) return flattenSession(result);
    return createMemorySessionService(markMemoryFallback)
      .list()
      .then((sessions) => sessions.find((s) => s.id === id) || null)
      .catch(() => null);
  },

  /**
   * 2026-12-05（会话工作目录显示与修改）：生效工作目录快照。
   *
   * HTTP-only（无 Tauri IPC）：接口不可用 ⇒ `null`（调用方显示"未知"，不臆造目录）。
   */
  getWorkspaceInfo: async (
    id: string,
  ): Promise<SessionWorkspaceInfo | null> => {
    try {
      const res = await apiHttp.get<SessionWorkspaceInfo>(
        ENDPOINTS.session.workspace(id),
      );
      if (res.ok) {
        _isUsingFallback = false;
        return res.data ?? null;
      }
      logger.warn("获取会话工作目录失败", { id, error: res.error });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "getWorkspaceInfo",
      });
    }
    return null;
  },

  getMessages: (sessionId: string): Promise<Message[]> => {
    return getOTelTracing().asyncWrap(
      "services:session:getMessages",
      async () => {
        try {
          const res = await apiHttp.get<Message[] | { messages?: Message[] }>(
            ENDPOINTS.session.messages(sessionId),
          );
          if (res.ok) {
            _isUsingFallback = false;
            return normalizeMessageList(res.data);
          }
          logger.warn("获取会话消息失败", { sessionId, error: res.error });
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "getMessages",
          });
          // 网络错误
        }
        const result = await tryTauri<Message[]>("get_session_messages", {
          sessionId,
        });
        if (result) return result;
        return [];
      },
    );
  },

  /**
   * 按需回补单条消息更早的过程块（首屏只带尾部窗口，避免单页数百 KB）。
   */
  loadMessageBlocks: async (
    sessionId: string,
    messageId: string,
    offset: number,
    limit = 40,
  ): Promise<{
    blocks: MessageBlock[];
    offset: number;
    total: number;
    hasEarlier: boolean;
    hasLater: boolean;
  } | null> => {
    try {
      const qs = new URLSearchParams({
        offset: String(Math.max(0, Math.floor(offset))),
        limit: String(Math.max(1, Math.floor(limit))),
      });
      const res = await apiHttp.get<{
        blocks?: MessageBlock[];
        offset?: number;
        total?: number;
        hasEarlier?: boolean;
        hasLater?: boolean;
      }>(`${ENDPOINTS.session.messageBlocks(sessionId, messageId)}?${qs}`);
      if (res.ok && res.data && Array.isArray(res.data.blocks)) {
        return {
          blocks: res.data.blocks,
          offset: typeof res.data.offset === "number" ? res.data.offset : 0,
          total: typeof res.data.total === "number" ? res.data.total : 0,
          hasEarlier: res.data.hasEarlier === true,
          hasLater: res.data.hasLater === true,
        };
      }
      logger.warn("加载更早消息块失败", {
        sessionId,
        messageId,
        error: res.error,
      });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "loadMessageBlocks",
      });
    }
    return null;
  },

  /**
   * B2（2026-10-30，一致性核查 §9.4）：整会话**按轮摘要**（一次请求，绝对轮号）。
   *
   * 服务端复用消息派生路径（含派生缓存），只做"按轮切分 + 60 字摘要"，不新增落盘 IO。
   * 失败时返回空数组并记 DEBUG 日志：调用方（轮次导航）回退为"只显示已加载轮次"，
   * 不影响会话可用性。
   */
  getRoundSummaries: async (
    sessionId: string,
    limit?: number,
  ): Promise<SessionRoundSummary[]> => {
    try {
      const qs = limit ? `?limit=${limit}` : "";
      const res = await apiHttp.get<{ rounds?: SessionRoundSummary[] }>(
        `${ENDPOINTS.session.roundSummaries(sessionId)}${qs}`,
      );
      if (res.ok) return res.data?.rounds ?? [];
      logger.debug("获取按轮摘要失败（导航回退为已加载轮次）", {
        sessionId,
        error: res.error,
      });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "getRoundSummaries",
      });
    }
    return [];
  },

  /**
   * M2-3 + G7（2026-08-23 更新）：加载会话对话数据（后端统一派生）
   *
   * P2-2（2026-08-23）：统一消费后端派生结果——后端 getSessionMessages 已实现
   * "事件派生优先（事件聚合 + 投影 lastEventSeq 版本覆盖）+ 投影兜底"，前端不再
   * 自行 events 派生 / 3 信号损坏检测 / legacy 合并 / 10 分钟匹配窗 / timestamp 二次排序。
   * （v0.1 的"增量双通道"设计已被后端派生内部吸收：覆盖判定在后端完成，前端无需
   * events 增量 + 投影增量双通道。）
   *
   * 回退：后端派生/投影失败（网络/异常）→ legacy messages 规整。
   */
  loadConversation: (
    sessionId: string,
    options?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      cursor?: string;
    },
  ): Promise<{
    messages: Message[];
    source: "events" | "legacy";
    hasMore: boolean;
    nextCursor?: string;
    projectionRevision?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:loadConversation",
      async () => {
        // P2-2（2026-08-23）：统一消费后端派生结果（评审 G7）——
        // 后端 getSessionMessages 已实现"事件派生优先（事件聚合 + 投影覆盖）+ 投影兜底"，
        // 前端不再自行 events 派生 / 3 信号损坏检测 / legacy 合并 / 10 分钟匹配窗。
        try {
          // KB-LONG-SESSION（2026-08-29）：长会话分页——limit >0 时后端只返回末尾 limit 条
          // （hasMore=true 表示还有更早），前端"加载更早"用 before=最早消息 lastEventSeq 续拉。
          const qs = new URLSearchParams();
          if (options?.limit != null) qs.set("limit", String(options.limit));
          if (options?.before != null) qs.set("before", String(options.before));
          if (options?.cursor != null) qs.set("cursor", options.cursor);
          // #27（2026-10-30）：可见条目预算 —— 后端按"非 tool 消息条数"切页，
          // 工具记录不再占首屏预算（真机 limit=30 里 27 条是 tool 记录）。
          if (options?.maxVisible != null)
            qs.set("maxVisible", String(options.maxVisible));
          const queryStr = qs.toString();
          const res = await apiHttp.get<
            | Message[]
            | {
                messages: Message[];
                hasMore: boolean;
                nextCursor?: string;
                projectionRevision?: string;
              }
          >(
            `${ENDPOINTS.session.messages(sessionId)}${queryStr ? `?${queryStr}` : ""}`,
          );
          if (res.ok && res.data) {
            // 兼容旧格式（纯数组）与新格式（{ messages, hasMore }）
            const data = res.data;
            const messages = Array.isArray(data)
              ? data.slice()
              : (data.messages ?? []).slice();
            const hasMore = !Array.isArray(data)
              ? data.hasMore === true
              : false;
            const nextCursor =
              !Array.isArray(data) && typeof data.nextCursor === "string"
                ? data.nextCursor
                : undefined;
            const projectionRevision =
              !Array.isArray(data) &&
              typeof data.projectionRevision === "string"
                ? data.projectionRevision
                : undefined;
            // N-56：仅完整会话结果入缓存。分页结果（limit 非空）只有最近一页，
            // 写入缓存会让"切走再切回"命中残缺列表且丢失"加载更早"入口。
            if (messages.length > 0 && options?.limit == null) {
              setSessionCache(sessionId, messages);
            }
            logger.info("loadConversation: 消费后端派生结果", {
              sessionId,
              messageCount: messages.length,
              hasMore,
              limit: options?.limit ?? null,
              before: options?.before ?? null,
            });
            return {
              messages,
              source: "events",
              hasMore,
              ...(nextCursor !== undefined ? { nextCursor } : {}),
              ...(projectionRevision !== undefined
                ? { projectionRevision }
                : {}),
            };
          }
          logger.warn("loadConversation 获取会话消息失败", {
            sessionId,
            error: res.error,
          });
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "loadConversation",
          });
        }

        // 回退：投影路径（后端 getMessages 已派生/投影，importLegacyMessages 规整）
        const rawFallback = await sessionService.getMessages(sessionId);
        const fallbackMessages = importLegacyMessages(rawFallback);
        return { messages: fallbackMessages, source: "legacy", hasMore: false };
      },
    );
  },

  clearAll: async (): Promise<void> => {
    try {
      const res = await apiHttp.delete<void>(ENDPOINTS.session.base);
      if (res.ok) {
        _isUsingFallback = false;
        return;
      }
      logger.warn("清除所有会话失败", { error: res.error });
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "clearAll" });
      // 网络错误
    }
    const result = await tryTauri<void>("clear_all_sessions");
    if (result !== null) return;
  },

  /**
   * A′（2026-09-23）：按**显式 id 列表**批删会话（`POST /v1/sessions/batch-delete`）。
   *
   * 前端"清空历史"由此 1 个请求完成，替代 N 个逐条 `DELETE /v1/sessions/:id`
   * —— 会话多时逐条会撞浏览器同源 6 连接上限，表现为"点了清不掉"。
   * 作用域由调用方按 id 判定，后端不做模块推断（消除方案 A 前后端口径不一致）。
   *
   * @param ids 待删除会话 id 列表（后端要求：非空数组、元素 `/^[A-Za-z0-9_-]{1,128}$/`、≤5000）
   * @returns `{ deleted, failed }` 实际删除/失败计数；后端非 ok 时 **抛错**（不静默成功）
   */
  batchDelete: async (
    ids: string[],
  ): Promise<{ deleted: number; failed: number }> => {
    return getOTelTracing().asyncWrap(
      "services:session:batchDelete",
      async () => {
        const res = await apiHttp.post<{
          success?: boolean;
          deleted?: number;
          failed?: number;
        }>(ENDPOINTS.session.batchDelete, { ids });
        if (!res.ok || res.data?.success !== true) {
          const msg = (
            res.data as { error?: { message?: string } } | null | undefined
          )?.error?.message;
          logger.warn("批量删除会话失败", {
            count: ids.length,
            error: res.error,
          });
          throw new Error(msg ?? i18n.t("chat.batchDeleteSessionsFailed"));
        }
        _isUsingFallback = false;
        return {
          deleted: res.data?.deleted ?? 0,
          failed: res.data?.failed ?? 0,
        };
      },
    );
  },

  /**
   * 删除单条消息
   */
  deleteMessage: async (
    sessionId: string,
    messageId: string,
  ): Promise<{ messages: Array<Record<string, unknown>> }> => {
    try {
      const res = await apiHttp.delete<{
        success: boolean;
        messages: Array<Record<string, unknown>>;
      }>(ENDPOINTS.session.messageById(sessionId, messageId));
      if (res.ok && res.data) {
        _isUsingFallback = false;
        return { messages: res.data.messages };
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "deleteMessage",
      });
      throw e;
    }
    throw new Error(i18n.t("chat.deleteMessageFailed"));
  },

  /**
   * 截断消息（回退到指定消息之前）
   */
  truncateMessages: async (
    sessionId: string,
    beforeMessageId: string,
  ): Promise<{
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    undoResults?: Array<{ roundId: number; success: boolean; error?: string }>;
  }> => {
    try {
      const res = await apiHttp.post<{
        success: boolean;
        messages: Array<Record<string, unknown>>;
        remainingRollbacks: number;
        undoResults?: Array<{
          roundId: number;
          success: boolean;
          error?: string;
        }>;
      }>(ENDPOINTS.session.messagesTruncate(sessionId), {
        beforeMessageId,
      });
      if (res.ok && res.data) {
        _isUsingFallback = false;
        return {
          messages: res.data.messages,
          remainingRollbacks: res.data.remainingRollbacks,
          undoResults: res.data.undoResults,
        };
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "truncateMessages",
      });
      throw e;
    }
    throw new Error(i18n.t("chat.truncateMessagesFailed"));
  },

  /**
   * 更新会话元数据（绑定模型、工作空间等）
   * M1-T1.3：后端 PATCH /v1/sessions/{id}/meta 已实现（session-handlers.ts）；
   * 请求失败返回 false（handleClientError 已记录），调用方按需降级
   */
  updateSessionMeta: async (
    sessionId: string,
    meta: {
      modelId?: string;
      providerId?: string;
      workspaceId?: string;
      tasksOverride?: Record<string, string>;
      /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入，后端 PATCH meta 落库） */
      workMode?: "plan" | "do";
      /**
       * B1（2026-11-09）：会话自主度（`demand` = 许愿式）。
       * 未经 UI 暴露（与行为一起在 B2 上线）；缺省（不传）⇒ 不改动会话已有自主度。
       */
      autonomy?: "interactive" | "demand";
      /**
       * P4b（2026-10-16）：会话级**工具能力 profile**（TG-4）能力标签（如 `media` / `coding`）
       * ⇒ 后端把对应工具类别追加进本会话可见白名单。
       * **程序化写入口**（渠道 / 侧车按需注入，对齐 TG-4），非 UI 开关；
       * 用户级可见性控制走设置页（`PUT /v1/settings/tools`）。未传 ⇒ 零行为变更。
       */
      toolProfile?: string[];
      /**
       * PR-3（2026-10-23）：会话级**审批模式**。
       * `auto-local` = 只读 + 会话工作区内的本地写自动执行（后端受 `FEATURE_SESSION_AUTO_LOCAL`
       * 开关约束，默认关）；缺省 `ask`。
       */
      approvalMode?: "ask" | "auto-local";
      /**
       * P1（2026-11-04）：会话级**权限模式**（UI 第三层；9 档，后端 400 校验）。
       * `null` ⇒ 清除会话覆盖、跟随进程默认档。
       */
      permissionMode?: SessionPermissionMode | null;
      /**
       * 2026-12-19：默认安全三档 preset（`workspace` 仅工作区 / `ask` 需确认 / `full` 全开）。
       * 由后端 `resolveSecurityTier` 单一映射到 approval_mode / permission_mode；
       * 与上面两个字段互斥（同时传后端 400）。
       */
      securityTier?: SecurityTier;
      /**
       * P0-1（2026-11-05）：会话工作区**重新定位**（绝对路径；后端校验「已存在目录」）。
       * 用户在工作区失效提示条里选中新目录后写入，下一轮工具 cwd 即跟随。
       * 2026-12-05：`null` = 清除会话覆盖（回落到项目目录 / 兜底目录）。
       */
      workspacePath?: string | null;
      /** 2026-12-26（Phase 24）：崩溃恢复自动续跑策略（resume/ask/off） */
      autoResumeMode?: "resume" | "ask" | "off";
    },
  ): Promise<boolean> => {
    try {
      const body: Record<string, unknown> = {};
      if (meta.modelId !== undefined) body.model = meta.modelId;
      if (meta.providerId !== undefined) body.provider_id = meta.providerId;
      if (meta.workspaceId !== undefined) body.workspace_id = meta.workspaceId;
      if (meta.tasksOverride !== undefined)
        body.tasks_override = meta.tasksOverride;
      if (meta.workMode !== undefined) body.work_mode = meta.workMode;
      // B1（2026-11-09）：自主度（后端白名单校验，非法值 400）
      if (meta.autonomy !== undefined) body.autonomy = meta.autonomy;
      if (meta.toolProfile !== undefined) body.tool_profile = meta.toolProfile;
      if (meta.approvalMode !== undefined)
        body.approval_mode = meta.approvalMode;
      // P1（2026-11-04）：权限模式（`null` 是合法值 = 清除会话覆盖，故用 !== undefined 判）
      if (meta.permissionMode !== undefined)
        body.permission_mode = meta.permissionMode;
      // 2026-12-19：三档 preset（后端白名单校验 + 单一映射，非法值 400）
      if (meta.securityTier !== undefined)
        body.security_tier = meta.securityTier;
      // P0-1（2026-11-05）：工作区重新定位（后端校验绝对路径 + 已存在目录）
      if (meta.workspacePath !== undefined)
        body.workspace_path = meta.workspacePath;
      if (meta.autoResumeMode !== undefined)
        body.auto_resume_mode = meta.autoResumeMode;
      const res = await apiHttp.patch(ENDPOINTS.session.meta(sessionId), body);
      if (res.ok) {
        _isUsingFallback = false;
        return true;
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "updateSessionMeta",
      });
      // 网络错误
    }
    logger.debug("updateSessionMeta 静默降级：PATCH API 不可用", { sessionId });
    return false;
  },

  /**
   * 2026-12-20（P0 默认安全 Web UI）：切换会话安全三档 preset。
   *
   * 与 CLI `/permissions tier set` 走同一后端入口（`PATCH /v1/sessions/:id/meta { security_tier }`），
   * 底层字段由后端 `resolveSecurityTier` 单一映射；返回后端回显的 `security_preset`，
   * 前端据此刷新本地会话（不自行复制映射表）。失败/响应缺少合法 preset ⇒ 返回 null（不伪造成功）。
   */
  updateSessionSecurityTier: async (
    sessionId: string,
    tier: SecurityTier,
    options?: { autonomy?: "interactive" | "demand" },
  ): Promise<SecurityTierPreset | null> => {
    try {
      const body: Record<string, unknown> = { security_tier: tier };
      if (options?.autonomy !== undefined) body.autonomy = options.autonomy;
      const res = await apiHttp.patch(ENDPOINTS.session.meta(sessionId), body);
      if (res.ok) {
        _isUsingFallback = false;
        const preset = (res.data as { security_preset?: unknown } | undefined)
          ?.security_preset;
        if (preset && typeof preset === "object") {
          const p = preset as Record<string, unknown>;
          if (
            p.tier === tier &&
            (p.approvalMode === "ask" || p.approvalMode === "auto-local") &&
            typeof p.permissionMode === "string" &&
            (p.permissionLevel === "readonly" ||
              p.permissionLevel === "standard" ||
              p.permissionLevel === "full")
          ) {
            return {
              tier: p.tier as SecurityTier,
              approvalMode: p.approvalMode as ApprovalMode,
              permissionMode: p.permissionMode as SessionPermissionMode,
              sandboxEnabled: p.sandboxEnabled !== false,
              permissionLevel:
                p.permissionLevel as SessionSandboxPermissionLevel,
            };
          }
        }
        logger.debug("updateSessionSecurityTier 响应缺少有效 security_preset", {
          sessionId,
          tier,
        });
        return null;
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "updateSessionSecurityTier",
      });
    }
    logger.debug("updateSessionSecurityTier 失败：PATCH API 不可用", {
      sessionId,
      tier,
    });
    return null;
  },

  compact: async (sessionId: string): Promise<unknown | null> => {
    try {
      const res = await apiHttp.post(ENDPOINTS.session.compact(sessionId));
      if (res.ok) {
        _isUsingFallback = false;
        return res.data;
      }
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "compact" });
      // 网络错误
    }
    logger.debug("compact 静默降级：API 不可用", { sessionId });
    return null;
  },

  // P2-22 同步：后端 prune 为全量修剪（无单会话实现），路由为 POST /v1/sessions/prune
  prune: async (): Promise<unknown | null> => {
    try {
      const res = await apiHttp.post(ENDPOINTS.session.prune);
      if (res.ok) {
        _isUsingFallback = false;
        return res.data;
      }
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "prune" });
      // 网络错误
    }
    logger.debug("prune 静默降级：API 不可用");
    return null;
  },

  getMemory: async (
    sessionId: string,
    query?: string,
    topK?: number,
  ): Promise<{ items: unknown[]; sessionId: string } | null> => {
    try {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (topK) params.set("topK", String(topK));
      const qs = params.toString();
      const url = `${ENDPOINTS.session.memory(sessionId)}${qs ? `?${qs}` : ""}`;
      const res = await apiHttp.get<{ items: unknown[]; sessionId: string }>(
        url,
      );
      if (res.ok) {
        _isUsingFallback = false;
        return res.data as { items: unknown[]; sessionId: string } | null;
      }
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "getMemory" });
      // 网络错误
    }
    logger.debug("getMemory 静默降级：API 不可用", { sessionId });
    return null;
  },
};
