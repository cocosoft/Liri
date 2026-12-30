import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import SessionTitle from "./SessionTitle";
import { useSessionStore } from "../../stores/sessionStore";
import { useRootStore } from "../../stores/root-store";
import { useNavigationStore } from "../../stores/navigationStore";
import { useChatInspectorStore } from "../../stores/chatInspectorStore";
import { toastError } from "../../stores/toastStore";
import { useChatStore } from "../../stores/chat";
import { useKnowledgeStore } from "../../stores/knowledgeStore";
import type { AppPage } from "../../stores/navigationStore";
import { getModuleMeta } from "../../stores/root-store/moduleRegistry";
import { fileService } from "../../services/fileService";
import { knowledgeService } from "../../services/knowledgeService";
import { sessionService } from "../../services/sessionService";
import { getOTelTracing } from "../../monitoring/otel/OTelTracing";
import { createLogger } from "@/utils/logger";

const logger = createLogger("GlobalSearchModal");
import { handleClientError } from "../../utils/handleError";
import {
  appendEventSearchHits,
  mergeEventSearchHits,
} from "../../utils/eventSearchResults";
import { requestEventSearchStreamPage } from "../../utils/eventSearchStreamPage";
import type { Session } from "../../types";

/** 搜索结果会话：Session + 模块类型（用于跳转正确页面，Session 类型本身无此字段） */
type SearchResultSession = Session & { moduleType?: string };

/** 消息全文搜索结果（后端 FTS5 /v1/sessions/messages/search 返回） */
type MessageSearchResult = {
  id: string;
  sessionId?: string;
  /** 原始消息 id（FTS 文档 id 是 `msg_<messageId>`，跳转定位需要裸 id） */
  messageId?: string;
  title: string;
  content: string;
  snippet: string;
  score: number;
  timestamp: number;
};

/** 2026-12-25：跨会话结构化事件搜索命中 */
type EventSearchResult = {
  sessionId: string;
  sessionTitle?: string;
  seq: number;
  type: string;
  time: number;
  messageId?: string;
  toolName?: string;
  snippet: string;
  score: number;
};

/** 事件搜索分页元信息（Phase 12） */
type EventSearchMeta = {
  total?: number;
  nextCursor?: string;
  staleCursor?: boolean;
};

/** M4 修复：扁平化搜索结果项（键盘导航用，判别联合类型） */
type SearchItem =
  | { kind: "session"; session: SearchResultSession }
  | { kind: "file"; file: FileRegistryRecord }
  | { kind: "knowledge"; item: KnowledgeItem }
  | { kind: "message"; message: MessageSearchResult }
  | { kind: "event"; event: EventSearchResult };
import type { FileRegistryRecord } from "../../types/file";
import type { KnowledgeItem } from "../../types/knowledge";

/**
 * 模块类型 → AppPage 映射。
 * media/office 有独立页面（H8 修正：原错误回退到 chat）；
 * calendar 已并入办公（D5）、translation 已并入聊天（D7），存量会话跳到归并后的模块。
 */
const MODULE_PAGE: Record<string, AppPage> = {
  chat: "chat",
  knowledge: "knowledge",
  files: "files",
  workspace: "workspace",
  project: "projects",
  media: "media",
  office: "office",
  calendar: "office",
  translation: "chat",
};

interface GlobalSearchModalProps {
  /** 是否显示 */
  isOpen: boolean;
  /** 关闭回调 */
  onClose: () => void;
  /** 是否为暗色主题（预留） */
  isDark?: boolean;
  /** §4.2-4（方案 B）：打开时预填的关键词（经 `/search 关键词` 打开时携带）；缺省不预填 */
  initialQuery?: string;
}

/**
 * GlobalSearchModal — 全局搜索弹窗
 *
 * 支持跨模块搜索：会话标题、文件名、知识库条目。
 * 快捷键：Ctrl+K / Cmd+K 唤起，Escape 关闭。
 * 搜索结果分组展示，点击会话/文件/知识库导航到对应页面。
 */
export default function GlobalSearchModal({
  isOpen,
  onClose,
  isDark: _isDark,
  initialQuery = "",
}: GlobalSearchModalProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [fileResults, setFileResults] = useState<FileRegistryRecord[]>([]);
  const [knowledgeResults, setKnowledgeResults] = useState<KnowledgeItem[]>([]);
  const [messageResults, setMessageResults] = useState<MessageSearchResult[]>(
    [],
  );
  const [eventResults, setEventResults] = useState<EventSearchResult[]>([]);
  const [eventSearchMeta, setEventSearchMeta] =
    useState<EventSearchMeta | null>(null);
  const [eventLoadingMore, setEventLoadingMore] = useState(false);
  const [eventLoadMoreError, setEventLoadMoreError] = useState<string | null>(
    null,
  );
  const [messageSearchMeta, setMessageSearchMeta] = useState<{
    skippedShards: number;
    timedOut: boolean;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  // M4 修复：请求序号，旧请求晚返回时丢弃（防抖竞态）
  const searchSeqRef = useRef(0);
  const eventStreamRef = useRef<AbortController | null>(null);
  const eventLoadMoreStreamRef = useRef<AbortController | null>(null);
  // M4 修复：键盘导航选中项（扁平化结果列表下标）
  const [activeIndex, setActiveIndex] = useState(-1);
  // P1-10: 搜索源从 chatSessions 改为 SessionHub 全量（含 media/office 等模块会话）
  const sessionsRecord = useRootStore((s) => s.sessions);
  const currentTempSessionId = useRootStore((s) => s.currentTempSession?.id);
  const worktrees = useRootStore((s) => s.worktrees);
  const allSessions = useMemo(
    () =>
      Object.values(sessionsRecord).filter((s) => {
        if (s.id === currentTempSessionId) return false;
        const anyS = s as unknown as {
          temporary?: boolean;
          metadata?: { temporary?: boolean };
        };
        return anyS.metadata?.temporary !== true && anyS.temporary !== true;
      }),
    [sessionsRecord, currentTempSessionId],
  );
  // 会话标题命中是**纯客户端过滤**：不参与远程防抖，流式期间 session 列表更新也能即时反映
  const sessionResults = useMemo<SearchResultSession[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return allSessions
      .filter((s) => s.title?.toLowerCase().includes(q))
      .slice(0, 5)
      .map(
        (s) =>
          ({
            id: s.id,
            title: s.title,
            createdAt: new Date(s.createdAt).toISOString(),
            updatedAt: new Date(s.updatedAt).toISOString(),
            // #2716：复用会话真实计数，避免标题命中恒显示 0 条消息
            messageCount:
              (s as unknown as { messageCount?: number }).messageCount ?? 0,
            roundCount:
              (s as unknown as { roundCount?: number }).roundCount ?? 0,
            // 携带归属信息：workspaceId（worktree ID）+ moduleType（模块类型，用于跳转）
            workspaceId: s.workspaceId,
            moduleType: s.moduleType,
          }) as SearchResultSession,
      );
  }, [allSessions, query]);
  const switchWorkspace = useRootStore((s) => s.switchWorkspace);
  const switchSession = useSessionStore((s) => s.switchSession);
  const setActivePage = useNavigationStore((s) => s.setActivePage);
  const setPendingFileSearch = useNavigationStore(
    (s) => s.setPendingFileSearch,
  );

  /** 聚焦输入框 */
  useEffect(() => {
    if (isOpen) {
      // §4.2-4（方案 B）：打开时可预填关键词（`/search 关键词`）；非预填场景传 ""
      setQuery(initialQuery);
      setFileResults([]);
      setKnowledgeResults([]);
      setMessageResults([]);
      setEventResults([]);
      setEventSearchMeta(null);
      setEventLoadingMore(false);
      setEventLoadMoreError(null);
      setMessageSearchMeta(null);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen, initialQuery]);

  /** 300ms 防抖搜索（M4：带请求序号，旧请求晚返回不覆盖新结果） */
  useEffect(() => {
    if (!query.trim()) {
      searchSeqRef.current += 1; // 使在途请求全部失效
      eventStreamRef.current?.abort();
      eventStreamRef.current = null;
      eventLoadMoreStreamRef.current?.abort();
      eventLoadMoreStreamRef.current = null;
      setSearching(false);
      setFileResults([]);
      setKnowledgeResults([]);
      setMessageResults([]);
      setEventResults([]);
      setEventSearchMeta(null);
      setEventLoadingMore(false);
      setEventLoadMoreError(null);
      setMessageSearchMeta(null);
      return;
    }

    const timer = setTimeout(async () => {
      setSearching(true);
      setEventSearchMeta(null);
      setEventLoadMoreError(null);
      const q = query.trim();
      const seq = ++searchSeqRef.current;
      // 竞态排查：本次请求序号——若后续"stale:drop"日志与完成日志交错，
      // 说明存在旧请求晚返回覆盖新结果的风险（序号机制应丢弃旧请求）
      logger.info("search:start", { query: q, seq });

      // 2026-12-07：三路远程搜索**并行**（此前串行 await，总延迟 = 三段之和）。
      // 会话标题命中已改为纯客户端 useMemo，不再参与本次防抖。
      // 2026-12-26（Phase 9 补齐）：事件搜索走 SSE partial 增量 + final 权威结果；
      // 流失败/不可用时回退同步端点，保证功能不退化。
      eventStreamRef.current?.abort();
      eventStreamRef.current = null;
      const eventStreamPromise = new Promise<{
        hits: EventSearchResult[];
        total?: number;
        nextCursor?: string;
        staleCursor?: boolean;
      }>((resolve, reject) => {
        let settled = false;
        const finish = (payload: {
          hits: EventSearchResult[];
          total?: number;
          nextCursor?: string;
          staleCursor?: boolean;
        }) => {
          if (settled) return;
          settled = true;
          resolve(payload);
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        void sessionService
          .searchAllEventsStream(
            { q, limit: 5 },
            {
              onPartial: (payload) => {
                if (seq !== searchSeqRef.current) return;
                setEventResults((prev) =>
                  mergeEventSearchHits(prev, payload.hits ?? [], 5),
                );
              },
              onFinal: (payload) => {
                const hits = payload.hits ?? [];
                const result = {
                  hits,
                  total: payload.total,
                  nextCursor: payload.nextCursor,
                  staleCursor: payload.staleCursor,
                };
                if (seq === searchSeqRef.current) {
                  setEventResults(hits);
                  setEventSearchMeta({
                    total: payload.total,
                    nextCursor: payload.nextCursor,
                    staleCursor: payload.staleCursor,
                  });
                }
                finish(result);
              },
              onError: fail,
            },
          )
          .then((controller) => {
            eventStreamRef.current = controller;
            if (seq !== searchSeqRef.current) controller.abort();
          })
          .catch(fail);
      });
      const [fileOutcome, knowledgeOutcome, messageOutcome, eventOutcome] =
        await Promise.allSettled([
          fileService.searchFiles({ query: q, limit: 5 }),
          knowledgeService.search(q),
          sessionService.searchMessagesWithMeta(q, 20),
          eventStreamPromise,
        ]);

      if (seq !== searchSeqRef.current) {
        logger.info("search:staleDrop", {
          seq,
          current: searchSeqRef.current,
          stage: "all",
        });
        return;
      }

      if (fileOutcome.status === "fulfilled") {
        setFileResults(fileOutcome.value.items.slice(0, 5));
      } else {
        handleClientError(fileOutcome.reason, {
          module: "components:chat:GlobalSearch",
          action: "searchFiles",
        });
        setFileResults([]);
      }

      if (knowledgeOutcome.status === "fulfilled") {
        setKnowledgeResults(
          (knowledgeOutcome.value as KnowledgeItem[]).slice(0, 5),
        );
      } else {
        handleClientError(knowledgeOutcome.reason, {
          module: "components:chat:GlobalSearch",
          action: "searchKnowledge",
        });
        setKnowledgeResults([]);
      }

      if (messageOutcome.status === "fulfilled") {
        setMessageResults(
          messageOutcome.value.results.filter(
            (r) => !currentTempSessionId || r.sessionId !== currentTempSessionId,
          ),
        );
        setMessageSearchMeta(messageOutcome.value.meta);
      } else {
        handleClientError(messageOutcome.reason, {
          module: "components:chat:GlobalSearch",
          action: "searchMessages",
        });
        setMessageResults([]);
        setMessageSearchMeta(null);
      }

      if (eventOutcome.status === "fulfilled") {
        setEventResults(
          (eventOutcome.value.hits ?? []).filter(
            (h) => !currentTempSessionId || h.sessionId !== currentTempSessionId,
          ),
        );
        setEventSearchMeta({
          total: eventOutcome.value.total,
          nextCursor: eventOutcome.value.nextCursor,
          staleCursor: eventOutcome.value.staleCursor,
        });
      } else if (seq !== searchSeqRef.current) {
        // 已被新请求取代，不触发回退同步搜索
      } else {
        try {
          const fallback = await sessionService.searchAllEvents({
            q,
            limit: 5,
          });
          if (seq === searchSeqRef.current) {
            setEventResults(fallback.hits ?? []);
            setEventSearchMeta({
              total: fallback.total,
              nextCursor: fallback.nextCursor,
              staleCursor: fallback.staleCursor,
            });
          }
        } catch (err) {
          if (seq === searchSeqRef.current) {
            handleClientError(err, {
              module: "components:chat:GlobalSearch",
              action: "searchAllEvents",
            });
            setEventResults([]);
            setEventSearchMeta(null);
          }
        }
      }

      // 竞态排查：请求完成（未被新请求取代）——与 search:start 成对出现；
      // 若只有 start 无 complete 也无 staleDrop，说明请求卡在 await（排查服务超时）
      logger.info("search:complete", {
        query: q,
        seq,
        fileCount:
          fileOutcome.status === "fulfilled"
            ? fileOutcome.value.items.length
            : 0,
        knowledgeCount:
          knowledgeOutcome.status === "fulfilled"
            ? knowledgeOutcome.value.length
            : 0,
        messageCount:
          messageOutcome.status === "fulfilled"
            ? messageOutcome.value.results.length
            : 0,
      });
      setSearching(false);
    }, 300);

    return () => {
      clearTimeout(timer);
      eventStreamRef.current?.abort();
      eventLoadMoreStreamRef.current?.abort();
      eventStreamRef.current = null;
    };
  }, [query]);

  /** M4 修复：扁平化结果列表，供键盘导航定位（顺序 = 会话 → 文件 → 知识库 → 消息） */
  const items = useMemo<readonly SearchItem[]>(
    () => [
      ...sessionResults.map((session) => ({
        kind: "session" as const,
        session,
      })),
      ...fileResults.map((file) => ({ kind: "file" as const, file })),
      ...knowledgeResults.map((item) => ({ kind: "knowledge" as const, item })),
      ...messageResults.map((message) => ({
        kind: "message" as const,
        message,
      })),
      ...eventResults.map((event) => ({
        kind: "event" as const,
        event,
      })),
    ],
    [
      sessionResults,
      fileResults,
      knowledgeResults,
      messageResults,
      eventResults,
    ],
  );

  // M4 修复：查询/结果变化时重置选中项
  useEffect(() => {
    setActiveIndex(-1);
  }, [query, items]);

  /** 点击会话结果：切换工作空间 + 会话 + 跳转正确模块页面 */
  const handleSessionClick = useCallback(
    async (session: SearchResultSession) => {
      const otel = getOTelTracing();
      const span = otel.startSpanSafe("session.switch.globalSearch", {
        sessionId: session.id,
        sessionTitle: session.title,
      });

      try {
        if (import.meta.env.DEV)
          logger.debug("[SessionSwitch] 全局搜索切换会话", {
            sessionId: session.id,
            sessionTitle: session.title,
            workspaceId: session.workspaceId,
            timestamp: Date.now(),
          });

        // P1-11: 先切换工作空间（如果有），再切换会话，再导航到正确模块
        if (session.workspaceId) {
          await switchWorkspace(session.workspaceId);
        }
        await switchSession(session.id);
        // 修复：原用 workspaceId（worktree ID，形如 wt_xxx）查模块类型表必然 miss、
        // 永远 fallback "chat"——改用 SessionRecord 携带的 moduleType（chat/media/office/...）
        const page = MODULE_PAGE[session.moduleType ?? "chat"] ?? "chat";
        // 排查跳转目标：记录 moduleType → page 解析结果，确认会话归属模块是否正确
        logger.info("GlobalSearchModal: 切换会话并导航", {
          sessionId: session.id,
          sessionTitle: session.title,
          workspaceId: session.workspaceId,
          moduleType: session.moduleType,
          targetPage: page,
        });

        if (import.meta.env.DEV)
          logger.debug("[SessionSwitch] 全局搜索切换会话成功", {
            sessionId: session.id,
            page,
            timestamp: Date.now(),
          });

        span?.setAttribute("status", "success");
        setActivePage(page);
        onClose();
      } catch (error) {
        if (import.meta.env.DEV)
          logger.error("[SessionSwitch] 全局搜索切换会话失败", {
            sessionId: session.id,
            sessionTitle: session.title,
            error: String(error),
            stack: (error as Error)?.stack,
            timestamp: Date.now(),
          });

        span?.setAttribute("status", "error");
        // issue #2132：切换失败必须给用户可见提示
        toastError(error instanceof Error ? error : new Error(String(error)));
        handleClientError(error, {
          module: "components:chat:GlobalSearchModal",
          action: "handleSessionClick",
          meta: { sessionId: session.id, sessionTitle: session.title },
        });
      } finally {
        otel.endSpanSafe(span);
      }
    },
    [switchSession, switchWorkspace, setActivePage, onClose],
  );

  /** 获取会话的归属显示信息 */
  const getSessionContext = (session: Session) => {
    if (session.workspaceId) {
      const ws = worktrees[session.workspaceId];
      if (ws) return { icon: "📁", name: ws.name, type: "workspace" };
    }
    // 默认为聊天模块
    return {
      icon: getModuleMeta("chat").emoji,
      name: t("nav.chat"),
      type: "module",
    };
  };

  /** 点击文件结果：带着关键词跳到文件页（文件页消费 pendingFileSearch） */
  const handleFileClick = useCallback(() => {
    setPendingFileSearch(query.trim() || null);
    setActivePage("files");
    onClose();
  }, [query, setPendingFileSearch, setActivePage, onClose]);

  /** 点击知识库结果：带着关键词跳到知识库页 */
  const handleKnowledgeClick = useCallback(() => {
    useKnowledgeStore.getState().setSearch({ query: query.trim() });
    setActivePage("knowledge");
    onClose();
  }, [query, setActivePage, onClose]);

  /** 2026-12-28 Issue #1786：搜索命中跳转统一检查目标消息是否在当前已加载页 */
  const locateLoadedMessage = useCallback(
    (messageId: string | undefined) => {
      const loaded = useChatStore.getState().messages as Array<{
        id?: unknown;
      }>;
      if (!messageId || !loaded.some((m) => m.id === messageId)) {
        toastError(new Error(t("chatInspector.locateMessageNotLoaded")));
        return;
      }
      useChatInspectorStore.getState().setHighlightedRoundId(messageId);
    },
    [t],
  );

  /** 点击消息结果：切换会话后滚动并高亮命中消息（虚拟列表内部定位） */
  const handleMessageClick = useCallback(
    async (message: MessageSearchResult) => {
      if (!message.sessionId) {
        handleFileClick();
        return;
      }
      // issue #2126：优先复用会话真实 workspaceId/moduleType，避免落到 chat 页面
      const knownSession = allSessions.find(
        (s) => s.id === message.sessionId,
      ) as SearchResultSession | undefined;
      await handleSessionClick(
        knownSession ??
          ({
            id: message.sessionId,
            title: message.title,
            createdAt: new Date(message.timestamp).toISOString(),
            updatedAt: new Date(message.timestamp).toISOString(),
            // #2716：未知会话不伪造 0 条消息（-1 表示未知，渲染时隐藏）
            messageCount: -1,
            roundCount: -1,
          } as SearchResultSession),
      );
      // FTS 文档 id 形如 `msg_<messageId>`；优先用后端返回的裸 id，回退剥离前缀
      const messageId = message.messageId ?? message.id.replace(/^msg_/, "");
      locateLoadedMessage(messageId);
    },
    [allSessions, handleFileClick, handleSessionClick, locateLoadedMessage],
  );

  /** 2026-12-25：点击跨会话事件命中，切换会话后按 messageId 或最近消息锚点定位 */
  const handleEventClick = useCallback(
    async (event: EventSearchResult) => {
      // issue #2126：事件命中同样复用真实会话归属信息
      const knownEventSession = allSessions.find(
        (s) => s.id === event.sessionId,
      ) as SearchResultSession | undefined;
      await handleSessionClick(
        knownEventSession ??
          ({
            id: event.sessionId,
            title: event.sessionTitle ?? event.sessionId,
            createdAt: new Date(event.time).toISOString(),
            updatedAt: new Date(event.time).toISOString(),
            // #2716：未知会话不伪造 0 条消息（-1 表示未知，渲染时隐藏）
            messageCount: -1,
            roundCount: -1,
          } as SearchResultSession),
      );
      let targetId = event.messageId;
      if (!targetId) {
        const messages = useChatStore.getState().messages as Array<{
          id: string;
          lastEventSeq?: number;
        }>;
        let best: { id: string; delta: number } | null = null;
        for (const m of messages) {
          if (typeof m.lastEventSeq !== "number") continue;
          const delta = Math.abs(m.lastEventSeq - event.seq);
          if (!best || delta < best.delta) best = { id: m.id, delta };
        }
        targetId = best?.id;
      }
      locateLoadedMessage(targetId);
    },
    [allSessions, handleSessionClick, locateLoadedMessage],
  );

  /** M4 修复：Escape 关闭 + ↑↓ 导航 + Enter 打开（此前提示存在但未实现） */
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      onClose();
      return;
    }
    if (items.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (e.key === "Enter" && activeIndex >= 0) {
      const item = items[activeIndex];
      if (!item) return;
      e.preventDefault();
      if (item.kind === "session") void handleSessionClick(item.session);
      else if (item.kind === "file") handleFileClick();
      else if (item.kind === "message") {
        void handleMessageClick(item.message);
      } else if (item.kind === "event") {
        void handleEventClick(item.event);
      } else handleKnowledgeClick();
    }
  };

  if (!isOpen) return null;

  const handleLoadMoreEvents = async () => {
    const cursor = eventSearchMeta?.nextCursor;
    const q = query.trim();
    if (!cursor || !q || eventLoadingMore) return;
    const seq = searchSeqRef.current;
    setEventLoadingMore(true);
    setEventLoadMoreError(null);
    eventLoadMoreStreamRef.current?.abort();
    eventLoadMoreStreamRef.current = null;
    try {
      let next: {
        hits: EventSearchResult[];
        total: number;
        nextCursor?: string;
        staleCursor?: boolean;
      };
      try {
        // 2026-12-27（Phase 37）：翻页优先走 SSE 流式端点（携带 cursor），
        // 流失败回退同步接口，保持结果可用性。
        next = await requestEventSearchStreamPage<EventSearchResult>({
          q,
          cursor,
          limit: 5,
          searchAllEventsStream:
            sessionService.searchAllEventsStream as unknown as Parameters<
              typeof requestEventSearchStreamPage<EventSearchResult>
            >[0]["searchAllEventsStream"],
          onController: (controller) => {
            eventLoadMoreStreamRef.current = controller;
            if (seq !== searchSeqRef.current) controller.abort();
          },
        });
      } catch (streamErr) {
        if (seq !== searchSeqRef.current) return;
        logger.warn("search:loadMoreStreamFallback", {
          error:
            streamErr instanceof Error ? streamErr.message : String(streamErr),
        });
        next = await sessionService.searchAllEvents({
          q,
          limit: 5,
          cursor,
        });
      }
      if (seq !== searchSeqRef.current) return;
      if (next.staleCursor) {
        setEventSearchMeta({
          total: next.total,
          nextCursor: undefined,
          staleCursor: true,
        });
        setEventLoadMoreError(
          t("chat.eventsCursorStale", "搜索结果已更新，请重新搜索"),
        );
        return;
      }
      setEventResults((prev) => appendEventSearchHits(prev, next.hits ?? []));
      setEventSearchMeta({
        total: next.total,
        nextCursor: next.nextCursor,
        staleCursor: next.staleCursor,
      });
    } catch (err) {
      if (seq === searchSeqRef.current) {
        setEventLoadMoreError(
          t("chat.loadMoreEventsFailed", "加载更多事件失败"),
        );
        handleClientError(err, {
          module: "components:chat:GlobalSearch",
          action: "loadMoreEvents",
        });
      }
    } finally {
      eventLoadMoreStreamRef.current = null;
      if (seq === searchSeqRef.current) setEventLoadingMore(false);
    }
  };

  const hasResults =
    sessionResults.length > 0 ||
    fileResults.length > 0 ||
    knowledgeResults.length > 0 ||
    messageResults.length > 0 ||
    eventResults.length > 0;
  const partialMessageSearch =
    !!messageSearchMeta?.timedOut ||
    (messageSearchMeta?.skippedShards ?? 0) > 0;
  const noResults =
    !searching && !!query && !hasResults && !partialMessageSearch;

  return (
    <>
      {/* 遮罩 */}
      <div
        className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* 搜索弹窗 —— §4.3-7：补无障碍语义（与 N-3 工作台抽屉同类，此前无 role/aria） */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("common.search")}
        className="fixed inset-x-0 top-[15%] z-50 mx-auto max-w-xl"
      >
        <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-700 overflow-hidden">
          {/* 搜索输入 */}
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 dark:border-gray-700">
            <svg
              className="w-5 h-5 text-gray-400 shrink-0"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
            <input
              ref={inputRef}
              id="global-search-input"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={t("chat.globalSearchPlaceholder")}
              className="flex-1 text-base bg-transparent border-none outline-none text-gray-800 dark:text-gray-200 placeholder-gray-400"
            />
            {searching && (
              <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin shrink-0" />
            )}
            <kbd className="hidden sm:inline-flex items-center px-2 py-0.5 text-xs text-gray-400 bg-gray-100 dark:bg-gray-700 rounded font-mono">
              Esc
            </kbd>
          </div>

          {/* 搜索结果 */}
          <div className="max-h-80 overflow-y-auto">
            {noResults && (
              <div className="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">
                {t("chat.noSearchResults")}
              </div>
            )}

            {/* 会话结果 */}
            {sessionResults.length > 0 && (
              <div>
                <div className="px-4 py-2 text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">
                  {t("chat.sessions")}
                </div>
                {sessionResults.map((session, i) => {
                  const ctx = getSessionContext(session);
                  const isActive = activeIndex === i;
                  return (
                    <button
                      key={session.id}
                      onClick={() => handleSessionClick(session)}
                      onMouseEnter={() => setActiveIndex(i)}
                      className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                        isActive
                          ? "bg-blue-50 dark:bg-blue-900/30"
                          : "hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      }`}
                    >
                      <span className="text-base shrink-0">{ctx.icon}</span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-gray-800 dark:text-gray-200">
                          <span className="text-[10px] text-gray-400 dark:text-gray-500 mr-1">
                            {ctx.name} /
                          </span>
                          <SessionTitle
                            text={session.title}
                            fallback={t("chat.untitledSession")}
                            className="inline"
                          />
                        </div>
                        <div className="text-xs text-gray-400 dark:text-gray-500">
                          {session.messageCount != null &&
                          session.messageCount >= 0
                            ? `${session.messageCount} ${t("chat.messages")}`
                            : ""}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 文件结果 */}
            {fileResults.length > 0 && (
              <div>
                <div className="px-4 py-2 text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider border-t border-gray-100 dark:border-gray-700">
                  {t("chat.files")}
                </div>
                {fileResults.map((file, i) => {
                  const globalIdx = sessionResults.length + i;
                  const isActive = activeIndex === globalIdx;
                  return (
                    <button
                      key={file.fileId || i}
                      onClick={handleFileClick}
                      onMouseEnter={() => setActiveIndex(globalIdx)}
                      className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                        isActive
                          ? "bg-blue-50 dark:bg-blue-900/30"
                          : "hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      }`}
                    >
                      <span className="text-base shrink-0">📄</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-gray-800 dark:text-gray-200 truncate">
                          {file.originalName}
                        </div>
                        <div className="text-xs text-gray-400 dark:text-gray-500 truncate font-mono">
                          {file.savedPath}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 知识库结果 */}
            {knowledgeResults.length > 0 && (
              <div>
                <div className="px-4 py-2 text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider border-t border-gray-100 dark:border-gray-700">
                  {t("chat.knowledge")}
                </div>
                {knowledgeResults.map((item, i) => {
                  const globalIdx =
                    sessionResults.length + fileResults.length + i;
                  const isActive = activeIndex === globalIdx;
                  return (
                    <button
                      key={item.id || i}
                      onClick={handleKnowledgeClick}
                      onMouseEnter={() => setActiveIndex(globalIdx)}
                      className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                        isActive
                          ? "bg-blue-50 dark:bg-blue-900/30"
                          : "hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      }`}
                    >
                      <span className="text-base shrink-0">📚</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-gray-800 dark:text-gray-200 truncate">
                          {item.title || item.content?.slice(0, 60)}
                        </div>
                        <div className="text-xs text-gray-400 dark:text-gray-500 truncate">
                          {item.tags?.length ? item.tags.join(", ") : ""}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 消息结果（FTS5 全文搜索，2026-09-18 新增） */}
            {(messageResults.length > 0 ||
              messageSearchMeta?.timedOut ||
              (messageSearchMeta?.skippedShards ?? 0) > 0) && (
              <div>
                <div className="px-4 py-2 text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider border-t border-gray-100 dark:border-gray-700">
                  {t("chat.messages")}
                </div>
                {(messageSearchMeta?.timedOut ||
                  (messageSearchMeta?.skippedShards ?? 0) > 0) && (
                  <div className="px-4 pb-1 text-[11px] text-amber-600 dark:text-amber-400">
                    {t("chat.searchPartialResults")}
                  </div>
                )}
                {messageResults.map((msg, i) => {
                  const globalIdx =
                    sessionResults.length +
                    fileResults.length +
                    knowledgeResults.length +
                    i;
                  const isActive = activeIndex === globalIdx;
                  return (
                    <button
                      key={msg.id || i}
                      onClick={() => {
                        void handleMessageClick(msg);
                      }}
                      onMouseEnter={() => setActiveIndex(globalIdx)}
                      className={`w-full flex items-start gap-3 px-4 py-2.5 text-left transition-colors ${
                        isActive
                          ? "bg-blue-50 dark:bg-blue-900/30"
                          : "hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      }`}
                    >
                      <span className="text-base shrink-0">💬</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-gray-800 dark:text-gray-200 truncate">
                          {msg.title}
                        </div>
                        <div className="text-xs text-gray-400 dark:text-gray-500 line-clamp-2">
                          {msg.snippet || msg.content.slice(0, 120)}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 事件结果（跨会话结构化事件搜索，2026-12-25 新增） */}
            {eventResults.length > 0 && (
              <div>
                <div className="px-4 py-2 text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider border-t border-gray-100 dark:border-gray-700">
                  {t("chat.events", "事件")}
                </div>
                {(eventSearchMeta ||
                  eventLoadingMore ||
                  eventLoadMoreError) && (
                  <div className="px-4 pb-2 flex items-center gap-2 text-[10px] text-gray-400">
                    {typeof eventSearchMeta?.total === "number" && (
                      <span data-testid="event-result-count">
                        {t(
                          "chat.eventsShownCount",
                          "已显示 {{shown}} / {{total}}",
                          {
                            shown: eventResults.length,
                            total: eventSearchMeta.total,
                          },
                        )}
                      </span>
                    )}
                    {eventSearchMeta?.nextCursor && (
                      <button
                        type="button"
                        disabled={eventLoadingMore}
                        onClick={() => void handleLoadMoreEvents()}
                        className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-blue-600 dark:text-blue-300 disabled:opacity-40"
                        data-testid="load-more-events"
                      >
                        {eventLoadingMore
                          ? t("chat.loadingMoreEvents", "加载中…")
                          : t("chat.loadMoreEvents", "加载更多事件")}
                      </button>
                    )}
                    {eventLoadMoreError && (
                      <span className="text-red-500">{eventLoadMoreError}</span>
                    )}
                  </div>
                )}
                {eventResults.map((event, i) => {
                  const globalIdx =
                    sessionResults.length +
                    fileResults.length +
                    knowledgeResults.length +
                    messageResults.length +
                    i;
                  const isActive = activeIndex === globalIdx;
                  return (
                    <button
                      key={`${event.sessionId}-${event.seq}-${event.type}`}
                      onClick={() => {
                        void handleEventClick(event);
                      }}
                      onMouseEnter={() => setActiveIndex(globalIdx)}
                      className={`w-full flex items-start gap-3 px-4 py-2.5 text-left transition-colors ${
                        isActive
                          ? "bg-blue-50 dark:bg-blue-900/30"
                          : "hover:bg-gray-50 dark:hover:bg-gray-700/50"
                      }`}
                    >
                      <span className="text-base shrink-0">🧩</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-gray-800 dark:text-gray-200 truncate">
                          {event.sessionTitle || event.sessionId}
                        </div>
                        <div className="text-xs text-gray-400 dark:text-gray-500 line-clamp-2">
                          #{event.seq} · {event.type} · {event.snippet}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 底部提示 */}
          <div className="px-4 py-2 border-t border-gray-100 dark:border-gray-700 flex items-center gap-4 text-[10px] text-gray-400">
            <span>
              <kbd className="px-1.5 py-0.5 bg-gray-100 dark:bg-gray-700 rounded font-mono text-[10px]">
                ↑↓
              </kbd>{" "}
              {t("chat.navigateHint")}
            </span>
            <span>
              <kbd className="px-1.5 py-0.5 bg-gray-100 dark:bg-gray-700 rounded font-mono text-[10px]">
                Enter
              </kbd>{" "}
              {t("chat.openHint")}
            </span>
            <span>
              <kbd className="px-1.5 py-0.5 bg-gray-100 dark:bg-gray-700 rounded font-mono text-[10px]">
                Esc
              </kbd>{" "}
              {t("chat.closeHint")}
            </span>
          </div>
        </div>
      </div>
    </>
  );
}
