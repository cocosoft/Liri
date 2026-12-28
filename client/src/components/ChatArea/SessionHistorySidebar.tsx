import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useSessionStore } from "../../stores/sessionStore";
import { useChatStore } from "../../stores/chat";
import { toastError, toastSuccess } from "../../stores/toastStore";
import { useRootStore } from "../../stores/root-store";
import { findReusableProjectBlankSession } from "../../utils/projectBlankSession";
import { sessionService } from "../../services/sessionService";
import { useCronActivityTasks } from "../../hooks/useCronActivity";
import { sseService } from "../../services/sseService";
import { getOTelTracing } from "../../monitoring/otel/OTelTracing";
import { handleClientError } from "../../utils/handleError";
import {
  resolveSessionGroupingWorkspaceId,
  resolveSessionWorkspaceId,
  sessionBelongsToProject,
  sessionMatchesModuleScope,
} from "@/stores/selectors";
import { createLogger } from "@/utils/logger";
import {
  isAbnormalSession,
  isEmptySession,
  isRequiresAction,
} from "@/utils/sessionStatus";
import { groupSessionsByTime } from "@/utils/sessionGrouping";
import { useSidebarWidth } from "./useSidebarWidth";
import {
  readSessionFilter,
  readSessionGroupMode,
  readSessionSectionFilter,
  writeSessionFilter,
  writeSessionGroupMode,
  writeSessionSectionFilter,
  type SessionFilter,
  type SessionGroupMode,
} from "./sessionListPrefs";

const logger = createLogger("SessionHistorySidebar");
import SessionContextMenu from "./SessionContextMenu";
import { triggerBlobDownload } from "../../utils/exportMessage";
import { isInsidePanel } from "./sidebarPanelHitTest";
import { createSessionSidebarMenuActions } from "./sessionSidebarMenuActions";
import { isSessionVisibleInFilter } from "../../utils/sessionVisibility";
import { nextActiveReadMarker } from "../../utils/sessionReadSync";
import SessionListItem from "./SessionListItem";
import TemporarySessionToggle from "./TemporarySessionToggle";
import { useDreamSessionIds } from "./useDreamSessionIds";
// 2026-10-16：折叠状态策略外迁为可测 hook（窄屏自动折叠不写偏好 + 回宽屏恢复）
import { useSidebarCollapse } from "./useSidebarCollapse";
import SessionDetailModal from "./SessionDetailModal";
import RecoveryCandidatesPanel from "./RecoveryCandidatesPanel";
import ExternalImportModal from "./ExternalImportModal";
import SessionTrashModal from "./SessionTrashModal";
import type { SessionHistorySidebarProps } from "./sessionHistorySidebarModel";
import SessionHistoryConfirmDialogs from "./SessionHistoryConfirmDialogs";
import {
  FILTER_LABELS,
  PINNED_GROUP_KEY,
  TIME_GROUP_LABEL_KEYS,
  sourceLabelOf,
} from "./sessionHistorySidebarModel";

/**
 * 会话历史侧栏组件
 * 位于聊天界面左侧，展示当前作用域内的会话记录。
 * 支持新建、切换、重命名、删除会话，可折叠/展开。
 */
function SessionHistorySidebar({
  scopeModuleType,
  scopeProjectId,
  basePath = "/chat",
}: SessionHistorySidebarProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  /** 来源标签（组件内绑定 t；签名不变，供 SessionListItem 的同名 prop 复用） */
  const getSourceLabel = useCallback(
    (source?: string) => sourceLabelOf(source, t),
    [t],
  );
  const {
    sessions,
    currentSession,
    switching,
    clearingCount,
    loadSessions,
    loadMoreSessions,
    loadAllSessions,
    hasMoreSessions,
    loadingMoreSessions,
    createSession,
    switchSession,
    deleteSession,
    clearAllSessions,
    togglePin,
    error,
  } = useSessionStore();

  // U-04（2026-10-19）：会话级实时状态（非当前会话也要可见）
  const streamControllers = useChatStore((s) => s.streamControllers);
  const pausedStreams = useChatStore((s) => s.pausedStreams);
  const lastActiveMessageId = useChatStore(
    (s) => s.messages[s.messages.length - 1]?.id ?? null,
  );
  const activeSessionId = currentSession?.id;
  const activeIsStreaming = activeSessionId
    ? Boolean(streamControllers[activeSessionId] || pausedStreams[activeSessionId])
    : false;
  const activeIsTemporary = activeSessionId
    ? useRootStore.getState().currentTempSession?.id === activeSessionId
    : false;
  const activeReadMarkerRef = useRef<string | null>(null);
  // 2026-12-28 Issue #1723：阅读中的活跃会话在新消息/流式结束后自动 markRead，
  // 避免侧栏因 updatedAt > lastReadAt 在阅读期间显示未读徽标。
  useEffect(() => {
    const result = nextActiveReadMarker(activeReadMarkerRef.current, {
      sessionId: activeSessionId,
      lastMessageId: lastActiveMessageId,
      isStreaming: activeIsStreaming,
      isTemporary: activeIsTemporary,
      isSwitching: switching,
    });
    activeReadMarkerRef.current = result.marker;
    if (!result.shouldMarkRead || !activeSessionId) return;
    void sessionService.markRead(activeSessionId).catch((err: unknown) => {
      handleClientError(
        err,
        {
          module: "ui:session-sidebar",
          action: "markReadActive",
          meta: { sessionId: activeSessionId },
        },
        "warn",
      );
    });
  }, [
    activeSessionId,
    activeIsStreaming,
    activeIsTemporary,
    switching,
    lastActiveMessageId,
  ]);

  // Task 3-3（可选）：会话列表的活动定时任务标识（共享 store，单一轮询）
  const sessionCronTasks = useCronActivityTasks();

  // 从 rootStore 获取模块上下文 + Hub 记录
  const rootSessions = useRootStore((s) => s.sessions);
  const moduleContext = useRootStore((s) => s.moduleContext);
  const contextReady = useRootStore((s) => s._contextReady);
  /** §4.3-9（2026-09-20）：工作区（项目）名 —— 会话列表按 workspaceId 分组时作为组标题 */
  const worktrees = useRootStore((s) => s.worktrees);
  /** §4.3-9：分组折叠状态（仅内存，默认全部展开）；key 为 workspaceId 或 "__ungrouped__" */
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  );

  // 已被梦境处理的会话 ID 集合
  const dreamProcessedIds = useDreamSessionIds();

  // 折叠状态（2026-10-16 根因修复：窄屏自动折叠只改内存、回宽屏恢复偏好；
  // 详见 `useSidebarCollapse.ts` 头注与台账 SIDEBAR-NARROW-AUTOCOLLAPSE-LEAK）
  const { isExpanded, toggleSidebar } = useSidebarCollapse();
  /**
   * 折叠栏（48px）的**临时展开（hover peek）**：鼠标移入即按展开态渲染完整列表。
   *
   * 原实现只有 CSS `hover:w-60`（宽度变宽）而内容分支仍走折叠 JSX ⇒ 展开后里面是
   * 「全部会话」占位符，**hover 也选不了会话**（真机实证 `[data-session-id]` = 0）。
   */
  const [hoverExpanded, setHoverExpanded] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  /**
   * 离开面板 ⇒ 结束 peek。
   *
   * ⚠️ `SessionContextMenu` / 确认框是 `position: fixed`（在面板盒子之外）但仍是面板的
   * **DOM 后代**：鼠标移入它们会先触发面板的 `mouseleave`（指针已离开盒子）——若不识别这一点，
   * 右键菜单/确认框会在点击瞬间被卸载。故用 `relatedTarget` 做后代判定。
   */
  const handlePanelMouseLeave = useCallback((e: React.MouseEvent) => {
    // `relatedTarget` 不保证是 Node（指针移出文档 / 移到浏览器 UI 时可能是 `window` 等）
    // ⇒ 判定收敛到 `isInsidePanel`（内含 `instanceof Node` 守卫 + 单测）
    if (isInsidePanel(panelRef.current, e.relatedTarget)) return;
    setHoverExpanded(false);
  }, []);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<SessionFilter>(() =>
    readSessionFilter(window.localStorage),
  );
  /** 2026-12-25：已归档会话视图（后端默认排除归档，仅该 tab 显式拉取） */
  const [archivedSessions, setArchivedSessions] = useState<typeof sessions>([]);
  const [archivedError, setArchivedError] = useState<string | null>(null);
  /** 2026-12-25：按会话分区（metadata.section）筛选；"all" 为不筛选 */
  const [sectionFilter, setSectionFilter] = useState(() =>
    readSessionSectionFilter(window.localStorage),
  );
  const availableSections = useMemo(
    () =>
      Array.from(
        new Set(
          [...sessions, ...archivedSessions]
            .map((s) => (s as unknown as { section?: unknown }).section)
            .filter((v): v is string => typeof v === "string" && v.length > 0),
        ),
      ).sort((a, b) => a.localeCompare(b)),
    [sessions, archivedSessions],
  );
  useEffect(() => {
    if (sectionFilter !== "all" && !availableSections.includes(sectionFilter)) {
      setSectionFilter("all");
      writeSessionSectionFilter(window.localStorage, "all");
    }
  }, [availableSections, sectionFilter]);
  const [archivedRefreshNonce, setArchivedRefreshNonce] = useState(0);
  /** 2026-12-07（P1-1）：默认按时间分组；项目分组保留为可切换视图 */
  const [groupMode, setGroupMode] = useState<SessionGroupMode>(() =>
    readSessionGroupMode(window.localStorage),
  );
  useEffect(() => {
    if (groupMode === "section" && availableSections.length === 0) {
      setGroupMode("time");
      writeSessionGroupMode(window.localStorage, "time");
    }
  }, [groupMode, availableSections.length]);
  /** 2026-12-07（P1-4）：键盘上下键选中的搜索结果 */
  const [activeResultId, setActiveResultId] = useState<string | null>(null);
  /** 2026-12-07（P2-2）：可拖拽侧栏宽度（持久化） */
  const { width: sidebarWidth, startResize } = useSidebarWidth();
  /** 2026-12-07（P2-3）：批量管理模式 */
  const [manageMode, setManageMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  /** 2026-12-25：批量移动分区输入（留空清除分区） */
  const [batchSectionInput, setBatchSectionInput] = useState("");
  /** 2026-12-26：外部 Agent 会话导入模态框 */
  const [showImportModal, setShowImportModal] = useState(false);
  const [showTrashModal, setShowTrashModal] = useState(false);
  /** #23：空会话（0 条消息）默认折叠，按需展开 */
  const [showEmptySessions, setShowEmptySessions] = useState(false);

  // 确认对话框状态
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  /** #23：清理空会话确认框 */
  const [showClearEmptyConfirm, setShowClearEmptyConfirm] = useState(false);
  /** #23：清理空会话进行中（防重复点击） */
  const [clearingEmpty, setClearingEmpty] = useState(false);
  // 虚拟列表状态
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const ESTIMATED_ITEM_HEIGHT = 56;
  // P10: 实测高度缓存，避免标题换行时虚拟列表偏移量不准
  // P3-5 修复：缓存键从数组索引改为会话 id——搜索过滤/删除后列表顺序变化，
  // 按索引缓存会导致高度张冠李戴、滚动位置闪跳。
  const measuredHeights = useRef<Record<string, number>>({});
  // P1-4: 首次测量后触发重新计算，修正基于预估值的不准确偏移量
  const [measuredCount, setMeasuredCount] = useState(0);
  const measureItem = useCallback(
    (sessionId: string, el: HTMLDivElement | null) => {
      if (el) {
        const h = el.getBoundingClientRect().height;
        const prev = measuredHeights.current[sessionId];
        measuredHeights.current[sessionId] = h;
        // 首次测量或高度变化时触发虚拟列表重新计算偏移量
        if (prev == null || prev !== h) {
          setMeasuredCount((c) => c + 1);
        }
      }
    },
    [],
  );
  // 右键菜单状态
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    sessionId: string;
  } | null>(null);

  // 会话详情弹窗状态
  const [detailSessionId, setDetailSessionId] = useState<string | null>(null);
  const detailSession = detailSessionId
    ? sessions.find((s) => s.id === detailSessionId)
    : null;

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, sessionId: string) => {
      e.preventDefault();
      setContextMenu({ x: e.clientX, y: e.clientY, sessionId });
    },
    [],
  );

  /** 2026-12-07：行内 `⋯` 按钮打开同一套菜单（位置取按钮右下角） */
  const handleOpenMenuFromButton = useCallback(
    (e: React.MouseEvent, sessionId: string) => {
      e.preventDefault();
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setContextMenu({ x: rect.right - 8, y: rect.bottom + 4, sessionId });
    },
    [],
  );

  // 点击外部关闭右键菜单
  useEffect(() => {
    if (!contextMenu) return;
    const handleClickOutside = () => setContextMenu(null);
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, [contextMenu]);

  const {
    handleRenameFromMenu,
    handleCopyIdFromMenu,
    handleExportTranscriptMarkdown,
    handleCopyReferenceFromMenu,
    handleExportSession,
    handleExportTranscript,
  } = createSessionSidebarMenuActions({
    sessions,
    t,
    setContextMenu,
    setEditingId,
    setEditTitle,
  });
  // M1-T1.3：togglePin 已持久化（PATCH metadata.pinned），失败需向用户报告
  const handlePinSession = async (sessionId: string) => {
    setContextMenu(null);
    try {
      await togglePin(sessionId);
    } catch (e) {
      const message =
        e instanceof Error && e.message.trim()
          ? e.message
          : t("chat.pinFailed");
      toastError(new Error(message));
      handleClientError(e, {
        module: "ui:session-sidebar",
        action: "pinSession",
      });
    }
  };

  const isArchived = (sessionId: string): boolean => {
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) return false;
    const archived =
      (session as unknown as { archivedAt?: unknown }).archivedAt ??
      (session as unknown as { metadata?: Record<string, unknown> }).metadata
        ?.archivedAt;
    return typeof archived === "string" && archived.length > 0;
  };

  const handleToggleArchive = async (sessionId: string) => {
    setContextMenu(null);
    const archived = isArchived(sessionId);
    try {
      if (archived) await sessionService.unarchive(sessionId);
      else await sessionService.archive(sessionId);
      await loadSessions();
      setArchivedRefreshNonce((n) => n + 1);
      toastSuccess(
        archived
          ? t("chat.unarchiveDone", "已取消归档")
          : t("chat.archiveDone", "会话已归档"),
      );
    } catch (e) {
      handleClientError(
        e,
        { module: "ui:session-sidebar", action: "archiveSession" },
        "warn",
      );
      toastError(
        new Error(
          e instanceof Error && e.message.trim()
            ? e.message
            : t("chat.archiveFailed", "归档操作失败"),
        ),
      );
    }
  };

  const handleCompact = async (sessionId: string) => {
    setContextMenu(null);
    try {
      const result = (await sessionService.compact(sessionId)) as {
        applied?: boolean;
      } | null;
      // 后端如实返回：只有真正应用（事件 + 投影已提交）才 applied:true
      if (!result) throw new Error("compact endpoint unavailable");
      if (!result.applied) {
        toastSuccess(t("chat.compactNoop", "当前无需压缩"));
        return;
      }
      toastSuccess(t("chat.compactDone", "上下文已压缩"));
      // 压缩已改写投影：当前会话需按读一致性重取，避免界面停留在压缩前历史
      if (useRootStore.getState().currentSessionId === sessionId) {
        const messages = await sessionService.getMessages(sessionId);
        useChatStore.getState().setMessages(messages);
      }
    } catch (e) {
      // U-06-6（2026-10-19）：原为静默 catch ⇒ 用户不知道压缩没生效
      handleClientError(
        e,
        { module: "ui:session-sidebar", action: "compactSession" },
        "warn",
      );
      toastError(new Error(t("chat.compactFailed")));
    }
  };

  const handleShowDetail = (sessionId: string) => {
    setDetailSessionId(sessionId);
    setContextMenu(null);
  };

  // M1-T1.3：置顶状态读自后端 metadata.pinned（经 flattenSession 展平）
  const isPinned = (sessionId: string): boolean => {
    return sessions.some((s) => s.id === sessionId && s.pinned);
  };

  const handleScroll = useCallback(() => {
    if (listContainerRef.current) {
      setScrollTop(listContainerRef.current.scrollTop);
    }
  }, []);

  // 2026-12-25：非当前会话收到新事件时，防抖刷新列表以更新未读徽标
  useEffect(() => {
    let timer: number | null = null;
    const handler = (data: Record<string, unknown>) => {
      const eventSessionId =
        typeof data.sessionId === "string" ? data.sessionId : "";
      if (!eventSessionId || eventSessionId === currentSession?.id) return;
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        void loadSessions();
      }, 800);
    };
    sseService.on("session:event", handler);
    return () => {
      sseService.off("session:event", handler);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [currentSession?.id, loadSessions]);

  // 搜索防抖：300ms 去抖
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [contentSearchError, setContentSearchError] = useState<string | null>(
    null,
  );
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // 2026-12-07（P1-4）：查询/筛选变化后清除键盘选中项，避免指向已不在结果里的会话
  useEffect(() => {
    setActiveResultId(null);
  }, [debouncedQuery, filterTab]);

  // 2026-12-07（P2-3）：退出管理模式时清空选择
  useEffect(() => {
    if (!manageMode) setSelectedIds(new Set());
  }, [manageMode]);

  // 2026-12-07（P2-4）：搜索需要覆盖未加载历史 ⇒ 有查询时自动补齐剩余页。
  // 仅搜索期间触发，平时仍按页加载。
  useEffect(() => {
    if (!debouncedQuery.trim() || !hasMoreSessions || loadingMoreSessions) {
      return;
    }
    void loadAllSessions();
  }, [debouncedQuery, hasMoreSessions, loadingMoreSessions, loadAllSessions]);

  // N-66（2026-09-20）：当前**作用域模块** —— 与 `filteredSessions` 内的判定同源
  // （`scopeModuleType ?? moduleContext.moduleType`），用于把搜索作用域下推给后端。
  // 注意：`filteredSessions` 内部另有同名局部变量，此处刻意用不同命名避免遮蔽。
  const searchScopeModuleType = scopeModuleType ?? moduleContext.moduleType;

  // §4.3-8（2026-09-20）：**正文命中**查询 —— 此前只有"标题/ID 本地过滤"，
  // 搜不到消息正文。现接入后端全文检索（`sessionService.searchMessages`，FTS5）。
  // 竞态防护沿用 GlobalSearchModal 的**请求序号**模式：仅采用最新一次查询的结果；
  // 失败时降级为"仅标题过滤"（不阻断列表）。
  const [contentHitSessionIds, setContentHitSessionIds] = useState<Set<string>>(
    new Set(),
  );
  // §4.3-8 增强②：正文命中片段（sessionId → 首个命中片段），用于在列表内展示上下文预览
  const [contentHitSnippets, setContentHitSnippets] = useState<
    Map<string, string>
  >(() => new Map());
  const contentSearchSeqRef = useRef(0);

  useEffect(() => {
    const q = debouncedQuery.trim();
    if (!q) {
      contentSearchSeqRef.current += 1; // 使在途请求全部失效
      setContentSearchError(null);
      setContentHitSessionIds(new Set());
      setContentHitSnippets(new Map());
      return;
    }
    const seq = ++contentSearchSeqRef.current;
    let cancelled = false;
    setContentSearchError(null);
    void (async () => {
      try {
        // N-66：下推当前模块作用域 —— 后端按该模块的会话集合在**截断前**过滤，
        // 避免"本模块确有命中却被全局前 50 条挤出"（此前搜 `compaction` 显示无结果）
        const hits = await sessionService.searchMessages(q, 50, {
          moduleType: searchScopeModuleType,
        });
        if (cancelled || seq !== contentSearchSeqRef.current) return; // 过期结果丢弃
        const ids = new Set<string>();
        const snippets = new Map<string, string>();
        for (const h of hits) {
          if (typeof h.sessionId !== "string" || !h.sessionId) continue;
          ids.add(h.sessionId);
          // 同一会话可能多条命中：只保留首条（FTS 结果按相关度排序）
          if (!snippets.has(h.sessionId) && h.snippet) {
            snippets.set(h.sessionId, h.snippet);
          }
        }
        setContentHitSessionIds(ids);
        setContentHitSnippets(snippets);
      } catch (e) {
        if (cancelled || seq !== contentSearchSeqRef.current) return;
        setContentSearchError(
          e instanceof Error && e.message.trim()
            ? e.message
            : t("chat.searchMessagesFailed"),
        );
        handleClientError(e, {
          module: "components:chat:SessionHistorySidebar",
          action: "searchMessages",
        });
        setContentHitSessionIds(new Set()); // 降级：仅标题/ID 过滤
        setContentHitSnippets(new Map());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, searchScopeModuleType, t]);

  const effectiveModuleType = scopeModuleType ?? moduleContext.moduleType;
  const effectiveProjectId = scopeProjectId ?? moduleContext.projectId;

  useEffect(() => {
    if (filterTab !== "archived") return;
    let cancelled = false;
    setArchivedError(null);
    void (async () => {
      try {
        const all = await sessionService.list({
          moduleType: effectiveModuleType,
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          includeArchived: true,
        });
        if (cancelled) return;
        const archived = all.filter((s) => {
          const archivedAt = (s as unknown as { archivedAt?: unknown })
            .archivedAt;
          return typeof archivedAt === "string" && archivedAt.length > 0;
        });
        setArchivedSessions(archived);
      } catch (e) {
        if (!cancelled) {
          setArchivedError(
            e instanceof Error && e.message.trim()
              ? e.message
              : t("chat.sessionLoadFailed"),
          );
          handleClientError(e, {
            module: "components:chat:SessionHistorySidebar",
            action: "loadArchivedSessions",
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    filterTab,
    effectiveModuleType,
    effectiveProjectId,
    archivedRefreshNonce,
    t,
  ]);
  /** 2026-12-07：没有项目数据时「按项目」只会得到单个「未分组」，隐藏切换以省一行高度 */
  const hasProjectGroups = Object.keys(worktrees).length > 0;

  /**
   * #23（2026-10-30）：**作用域 + 搜索**过滤结果（不含 tab / 空会话折叠）。
   *
   * 拆出来是为了让「空会话计数」与「列表内容」同源：折叠开关与清理入口都基于这一份
   * 结果，避免两处各算一次导致"显示 3 个空会话但清理按钮说 4"。
   */
  const scopedSessions = useMemo(() => {
    // 0. 模块类型 + 项目过滤（替代旧的 worktree 作用域过滤）
    //    判据已收敛进 `sessionMatchesModuleScope`（可单测，见 selectors.ts）
    //    2026-12-05：项目作用域走**显式严格分支** —— 只认当前项目归属，
    //    不再与任何模块级 fallback 混用（列表里绝不出现其它项目的会话）。
    const projectScope =
      effectiveModuleType === "project" && Boolean(effectiveProjectId);
    const sourceSessions =
      filterTab === "archived" ? archivedSessions : sessions;
    let result = sourceSessions.filter((s) =>
      isSessionVisibleInFilter(s, filterTab) &&
      (projectScope
        ? sessionBelongsToProject(s, effectiveProjectId as string)
        : sessionMatchesModuleScope(
            s,
            rootSessions[s.id]?.moduleType,
            effectiveModuleType,
            effectiveProjectId,
          )),
    );

    // 1. 搜索过滤（§4.3-8：标题/ID 本地匹配 **或** 消息正文 FTS 命中）
    if (debouncedQuery.trim()) {
      const lower = debouncedQuery.toLowerCase();
      result = result.filter(
        (s) =>
          s.title.toLowerCase().includes(lower) ||
          s.id.toLowerCase().includes(lower) ||
          contentHitSessionIds.has(s.id),
      );
    }
    return result;
  }, [
    sessions,
    archivedSessions,
    filterTab,
    debouncedQuery,
    contentHitSessionIds,
    rootSessions,
    effectiveModuleType,
    effectiveProjectId,
  ]);

  /** 当前作用域下的空会话（0 条消息）—— 折叠开关与清理入口共用 */
  const emptyScopedSessions = useMemo(
    () => scopedSessions.filter((s) => isEmptySession(s)),
    [scopedSessions],
  );

  const filteredSessions = useMemo(() => {
    let result = scopedSessions;

    // 1. 过滤 tab / chip（2026-12-07：新增运行中 / 待审批 / 异常）
    if (filterTab === "pinned") {
      result = result.filter((s) => s.pinned);
    } else if (filterTab === "live") {
      result = result.filter((s) => Boolean(streamControllers[s.id]));
    } else if (filterTab === "approval") {
      result = result.filter((s) => isRequiresAction(s.status));
    } else if (filterTab === "abnormal") {
      result = result.filter((s) => isAbnormalSession(s));
    } else if (filterTab === "archived") {
      result = result.filter((s) => {
        const archivedAt = (s as unknown as { archivedAt?: unknown })
          .archivedAt;
        return typeof archivedAt === "string" && archivedAt.length > 0;
      });
    }

    // 1.5 2026-12-25：按分区筛选（不选分区时不改变原列表）
    if (sectionFilter !== "all") {
      result = result.filter(
        (s) =>
          (s as unknown as { section?: unknown }).section === sectionFilter,
      );
    }

    // 2. #23：空会话**默认折叠**（0 条消息的壳会话不再混在正常会话里）；
    //    需要查看时用筛选条右侧的「空会话 N」开关展开。
    if (!showEmptySessions && filterTab !== "archived") {
      result = result.filter((s) => !isEmptySession(s));
    }

    // 3. 固定会话优先（非"已固定" tab 时，仅在过滤后的结果中置顶）
    if (filterTab !== "pinned" && result.some((s) => s.pinned)) {
      const pinnedItems = result.filter((s) => s.pinned);
      const normalItems = result.filter((s) => !s.pinned);
      return [...pinnedItems, ...normalItems];
    }
    return result;
  }, [
    scopedSessions,
    filterTab,
    sectionFilter,
    showEmptySessions,
    streamControllers,
  ]);

  /**
   * 会话列表行：时间分组（默认）/ 项目分组（可切换）/ 项目作用域平铺。
   *
   * 设计约束：
   * - **项目作用域下不分组**：`scopeProjectId` 存在时已是单一项目，分组只会退化为平铺。
   * - **时间分组保留置顶优先**：置顶会话单独成组，其余按今天/昨天/近 7 天/更早。
   * - **项目分组保持组内置顶**（跨组置顶在分组语义下取消）。
   * - 折叠的组**只产出组标题行**，其会话行不进入 `rows` ⇒ 虚拟滚动总高度自动正确。
   */
  const GROUP_UNASSIGNED = "__ungrouped__";
  const rows = useMemo(() => {
    type SessionItem = (typeof filteredSessions)[number];
    type Row =
      | {
          kind: "group";
          key: string;
          wsId: string;
          name: string;
          count: number;
        }
      | { kind: "session"; key: string; session: SessionItem };

    // 项目作用域下不分组（只有一组，分组无信息量）
    if (scopeProjectId) {
      return filteredSessions.map<Row>((s) => ({
        kind: "session",
        key: s.id,
        session: s,
      }));
    }

    // P1-1（2026-12-07）：默认按时间分组，避免 131 条会话全部落在「未分组」
    if (groupMode === "time") {
      const out: Row[] = [];
      const pinned = filteredSessions.filter((s) => s.pinned);
      const rest = filteredSessions.filter((s) => !s.pinned);
      if (pinned.length > 0) {
        out.push({
          kind: "group",
          key: `group:${PINNED_GROUP_KEY}`,
          wsId: PINNED_GROUP_KEY,
          name: t("chat.filterPinned"),
          count: pinned.length,
        });
        if (!collapsedGroups.has(PINNED_GROUP_KEY)) {
          for (const s of pinned) {
            out.push({ kind: "session", key: s.id, session: s });
          }
        }
      }
      for (const bucket of groupSessionsByTime(rest)) {
        const groupKey = `time:${bucket.key}`;
        out.push({
          kind: "group",
          key: `group:${groupKey}`,
          wsId: groupKey,
          name: t(TIME_GROUP_LABEL_KEYS[bucket.key]),
          count: bucket.items.length,
        });
        if (collapsedGroups.has(groupKey)) continue;
        for (const s of bucket.items) {
          out.push({ kind: "session", key: s.id, session: s });
        }
      }
      return out;
    }

    if (groupMode === "section") {
      const sectionGroups = new Map<string, SessionItem[]>();
      for (const s of filteredSessions) {
        const rawSection = (s as unknown as { section?: unknown }).section;
        const key =
          typeof rawSection === "string" && rawSection.trim().length > 0
            ? rawSection.trim()
            : GROUP_UNASSIGNED;
        const list = sectionGroups.get(key);
        if (list) list.push(s);
        else sectionGroups.set(key, [s]);
      }
      const ordered = [...sectionGroups.keys()].sort((a, b) => {
        if (a === GROUP_UNASSIGNED) return 1;
        if (b === GROUP_UNASSIGNED) return -1;
        return a.localeCompare(b);
      });
      const out: Row[] = [];
      for (const key of ordered) {
        const list = sectionGroups.get(key) ?? [];
        const collapseKey = `section:${key}`;
        out.push({
          kind: "group",
          key: `group:${collapseKey}`,
          wsId: collapseKey,
          name:
            key === GROUP_UNASSIGNED ? t("chat.ungroupedSessions") : `#${key}`,
          count: list.length,
        });
        if (collapsedGroups.has(collapseKey)) continue;
        const pinned = list.filter((x) => x.pinned);
        const normal = list.filter((x) => !x.pinned);
        for (const s of [...pinned, ...normal]) {
          out.push({ kind: "session", key: s.id, session: s });
        }
      }
      return out;
    }

    const groups = new Map<string, SessionItem[]>();
    const latestTs = new Map<string, number>();
    for (const s of filteredSessions) {
      // N-62 V2：与项目作用域过滤同源同判据（只用会话自身值，不取 Hub 覆盖）
      // Phase 0.D：工作区已移除的工作区会话归入「未分组」，不形成幽灵分组。
      const wsId =
        resolveSessionGroupingWorkspaceId(
          resolveSessionWorkspaceId(s.workspaceId),
          worktrees,
        ) || GROUP_UNASSIGNED;
      const key = wsId || GROUP_UNASSIGNED;
      const list = groups.get(key);
      if (list) list.push(s);
      else groups.set(key, [s]);
      // `updatedAt` 是 **ISO 字符串**（非时间戳）⇒ 解析为毫秒用于组排序；解析失败按 0（排最后）
      const ts = s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0;
      if (ts > (latestTs.get(key) ?? 0)) latestTs.set(key, ts);
    }

    const orderedKeys = [...groups.keys()].sort((a, b) => {
      if (a === GROUP_UNASSIGNED) return 1;
      if (b === GROUP_UNASSIGNED) return -1;
      return (latestTs.get(b) ?? 0) - (latestTs.get(a) ?? 0);
    });

    const out: Row[] = [];
    for (const key of orderedKeys) {
      const list = groups.get(key) ?? [];
      const name =
        key === GROUP_UNASSIGNED
          ? t("chat.ungroupedSessions")
          : (worktrees[key]?.name ?? key.slice(0, 8));
      out.push({
        kind: "group",
        key: `group:${key}`,
        wsId: key,
        name,
        count: list.length,
      });
      if (collapsedGroups.has(key)) continue;
      // 组内：已固定优先（跨组置顶在分组语义下取消）
      const pinned = list.filter((x) => x.pinned);
      const normal = list.filter((x) => !x.pinned);
      for (const s of [...pinned, ...normal]) {
        out.push({ kind: "session", key: s.id, session: s });
      }
    }
    return out;
  }, [
    filteredSessions,
    worktrees,
    scopeProjectId,
    collapsedGroups,
    t,
    groupMode,
  ]);

  /** §4.3-9：切换某分组的折叠状态 */
  const toggleGroup = useCallback((wsId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(wsId)) next.delete(wsId);
      else next.add(wsId);
      return next;
    });
  }, []);

  /** P2-3：选中的会话（按当前加载的 sessions 过滤，避免残留已删除 id） */
  const selectedSessionList = useMemo(
    () => sessions.filter((s) => selectedIds.has(s.id)),
    [sessions, selectedIds],
  );

  const allVisibleSelected =
    filteredSessions.length > 0 &&
    filteredSessions.every((s) => selectedIds.has(s.id));

  const handleToggleSelect = (sessionId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const handleToggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredSessions.map((s) => s.id)));
    }
  };

  /** 2026-12-07：筛选 / 分组偏好写盘（刷新后保持） */
  const handleRecoverStale = async (sessionId: string) => {
    try {
      await sessionService.recoverStaleSession(sessionId);
      await useSessionStore.getState().loadSessions();
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:SessionHistorySidebar",
        action: "recoverStaleSession",
      });
    }
  };

  const handleFilterChange = (tab: SessionFilter) => {
    setFilterTab(tab);
    writeSessionFilter(window.localStorage, tab);
  };

  const handleGroupModeChange = (mode: SessionGroupMode) => {
    setGroupMode(mode);
    writeSessionGroupMode(window.localStorage, mode);
  };

  const handleBatchSetSection = async () => {
    if (selectedIds.size === 0) return;
    setBatchBusy(true);
    try {
      const section = batchSectionInput.trim() || null;
      const expectedRevisions: Record<string, number> = {};
      for (const id of selectedIds) {
        const current = sessions.find((s) => s.id === id);
        if (current?.metadataRevision !== undefined) {
          expectedRevisions[id] = current.metadataRevision;
        }
      }
      const result = await sessionService.batchUpdateSection(
        [...selectedIds],
        section,
        expectedRevisions,
      );
      if (result.updated > 0) {
        toastSuccess(
          section
            ? t("chat.batchSectionDone", {
                count: result.updated,
                section,
              })
            : t("chat.batchSectionCleared", { count: result.updated }),
        );
      }
      if (result.failed.length > 0) {
        toastError(
          new Error(
            t("chat.batchSectionFailed", { count: result.failed.length }),
          ),
        );
      }
      await loadSessions();
    } catch (e) {
      const message =
        e instanceof Error && e.message.trim()
          ? e.message
          : t("chat.updateSectionFailed");
      toastError(new Error(message));
      handleClientError(e, {
        module: "ui:session-sidebar",
        action: "batchSetSection",
      });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchPin = async () => {
    const targets = selectedSessionList.filter((s) => !s.pinned);
    if (targets.length === 0) return;
    setBatchBusy(true);
    let failed = 0;
    for (const session of targets) {
      try {
        await togglePin(session.id);
      } catch (e) {
        failed += 1;
        handleClientError(
          e,
          { module: "ui:session-sidebar", action: "batchPin" },
          "warn",
        );
      }
    }
    setBatchBusy(false);
    if (failed > 0) {
      toastError(new Error(t("chat.batchPinFailed", { count: failed })));
    } else {
      toastSuccess(t("chat.batchPinDone", { count: targets.length }));
    }
  };

  const handleBatchExport = () => {
    if (selectedSessionList.length === 0) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      count: selectedSessionList.length,
      sessions: selectedSessionList.map((s) => ({
        id: s.id,
        title: s.title,
        source: s.source,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount,
        roundCount: s.roundCount,
        status: s.status,
        pinned: s.pinned,
      })),
    };
    triggerBlobDownload(
      new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json;charset=utf-8",
      }),
      `sessions-selection-${Date.now()}.json`,
    );
    toastSuccess(
      t("chat.batchExportDone", { count: selectedSessionList.length }),
    );
  };

  const handleConfirmBatchDelete = async () => {
    setConfirmBatchDelete(false);
    const ids = [...selectedIds];
    if (ids.length === 0 || batchBusy) return;
    setBatchBusy(true);
    let failed = 0;
    for (const id of ids) {
      try {
        await deleteSession(id);
      } catch (e) {
        failed += 1;
        handleClientError(
          e,
          { module: "ui:session-sidebar", action: "batchDelete" },
          "warn",
        );
      }
    }
    setBatchBusy(false);
    setSelectedIds(new Set());
    if (failed > 0) {
      toastError(new Error(t("chat.batchDeletePartial", { count: failed })));
    } else {
      toastSuccess(t("chat.batchDeleteDone", { count: ids.length }));
    }
  };
  const VIRTUAL_SCROLL_THRESHOLD = 50;
  // §4.3-9：虚拟化基于**分组后的行**（含组标题行），阈值取 rows.length
  const useVirtualScroll = rows.length > VIRTUAL_SCROLL_THRESHOLD;

  const virtualList = useMemo(() => {
    if (!useVirtualScroll) {
      return {
        total: rows.length,
        visibleItems: rows,
        offsetY: 0,
        startIdx: 0,
        totalHeight: 0,
      };
    }
    const total = rows.length;
    const viewportHeight = listContainerRef.current?.clientHeight || 400;
    const overscan = 5;

    // P3-5 修复：按**行 key** 读取实测高度（会话行 key=session.id；组标题行 key=`group:<wsId>`）
    const getHeight = (i: number): number =>
      measuredHeights.current[rows[i]?.key ?? ""] ?? ESTIMATED_ITEM_HEIGHT;

    // P10: 用实测高度计算 startIdx 和 offsetY，替代固定 ESTIMATED_ITEM_HEIGHT
    let cumulative = 0;
    let startIdx = 0;
    for (let i = 0; i < total; i++) {
      const h = getHeight(i);
      if (cumulative + h > scrollTop - overscan * ESTIMATED_ITEM_HEIGHT) {
        startIdx = Math.max(0, i - overscan);
        // 回退到 startIdx 的累积高度
        cumulative = 0;
        for (let j = 0; j < startIdx; j++) {
          cumulative += getHeight(j);
        }
        break;
      }
      cumulative += h;
      startIdx = i;
    }

    // 计算可见结束索引
    let visibleCumulative = cumulative;
    let endIdx = startIdx;
    for (let i = startIdx; i < total; i++) {
      const h = getHeight(i);
      visibleCumulative += h;
      endIdx = i + 1;
      if (
        visibleCumulative >=
        scrollTop + viewportHeight + overscan * ESTIMATED_ITEM_HEIGHT
      )
        break;
    }

    // 计算总高度（实测 + 估算）
    let totalHeight = 0;
    for (let i = 0; i < total; i++) {
      totalHeight += getHeight(i);
    }

    return {
      total,
      visibleItems: rows.slice(startIdx, endIdx),
      offsetY: cumulative,
      startIdx,
      totalHeight,
    };
    // N-30：补 `useVirtualScroll`（`:387` 的局部布尔，非 hook）—— 它是 useMemo 内
    // 的早退分支条件，缺失时虚拟滚动开关切换不会重算。
    // `measuredCount` 是**刻意的额外依赖**：`measuredHeights` 是 ref，其变更经
    // `setMeasuredCount` 触发本 useMemo 重算；eslint 静态分析看不到 ref→state 这条
    // 链路，故误判为"多余依赖"——移除会导致实测高度更新后滚动位置不再重算（功能回归）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, scrollTop, measuredCount, useVirtualScroll]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  const handleNewSession = async () => {
    // Phase 4.2：项目作用域内复用已有空白会话（保留未发送草稿）
    if (scopeModuleType === "project" && scopeProjectId) {
      const blank = findReusableProjectBlankSession(scopeProjectId);
      if (blank) {
        await switchSession(blank.id);
        navigate(basePath);
        return;
      }
    }
    // 方案 D（2026-09-16）：编号基于全量会话数，避免搜索过滤态新建重名
    const title =
      t("chat.newSession") + ` ${Object.keys(rootSessions).length + 1}`;
    try {
      await createSession(title);
      navigate(basePath);
    } catch {
      // W1 修复：创建失败已由 createChatSession 内 toast + 记录，不再误跳转
    }
  };

  const handleSwitchSession = async (id: string) => {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe("session.switch", {
      sessionId: id,
      prevSessionId: currentSession?.id ?? "none",
    });

    try {
      if (import.meta.env.DEV)
        logger.info("[SessionSwitch] 开始切换会话", {
          sessionId: id,
          prevSessionId: currentSession?.id ?? "none",
          timestamp: Date.now(),
        });

      await switchSession(id);
      // Issue #1750：切换完成后由活跃已读 effect（switching=false + 消息稳定）统一 markRead，
      // 此处不再重复调用。

      if (import.meta.env.DEV)
        logger.info("[SessionSwitch] 会话切换成功", {
          sessionId: id,
          timestamp: Date.now(),
        });

      span?.setAttribute("status", "success");
      navigate(basePath);
    } catch (error) {
      if (import.meta.env.DEV)
        logger.error("[SessionSwitch] 会话切换失败", {
          sessionId: id,
          prevSessionId: currentSession?.id ?? "none",
          error: String(error),
          stack: (error as Error)?.stack,
          timestamp: Date.now(),
        });

      span?.setAttribute("status", "error");
      handleClientError(error, {
        module: "components:chat:SessionHistorySidebar",
        action: "handleSwitchSession",
        meta: { sessionId: id, prevSessionId: currentSession?.id ?? "none" },
      });
    } finally {
      otel.endSpanSafe(span);
    }
  };

  /**
   * 2026-12-07（P1-4）：搜索框键盘导航。
   * ↑/↓ 在结果间移动高亮，Enter 切换到选中会话（无选中时取第一条），Esc 清空搜索。
   */
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setSearchQuery("");
      setActiveResultId(null);
      return;
    }
    if (!debouncedQuery.trim() || filteredSessions.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const currentIndex = activeResultId
        ? filteredSessions.findIndex((s) => s.id === activeResultId)
        : -1;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        (currentIndex + delta + filteredSessions.length) %
        filteredSessions.length;
      const next = filteredSessions[nextIndex];
      if (!next) return;
      setActiveResultId(next.id);
      requestAnimationFrame(() => {
        document
          .getElementById(`session-item-${next.id}`)
          ?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const target =
        (activeResultId &&
          filteredSessions.find((s) => s.id === activeResultId)) ||
        filteredSessions[0];
      if (target) void handleSwitchSession(target.id);
    }
  };

  const handleDeleteSession = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setDeleteTarget(id);
  };

  const handleConfirmDelete = async () => {
    const target = deleteTarget;
    if (!target) return;
    setDeleteTarget(null);
    await deleteSession(target);
    const deleteError = useSessionStore.getState().error;
    if (deleteError) {
      // 2026-12-28 Issue #1764：侧栏列表非空时不展示 error 状态，删除失败需 toast 反馈
      toastError(new Error(deleteError.replace(/^Error:\s*/, "")));
    }
  };

  const handleCancelDelete = () => {
    setDeleteTarget(null);
  };

  const handleDoubleClick = (id: string, title: string) => {
    setEditingId(id);
    setEditTitle(title);
  };

  const handleRenameBlur = () => {
    const targetId = editingId;
    const title = editTitle.trim();
    setEditingId(null);
    setEditTitle("");
    if (!targetId || !title) return;
    const store = useSessionStore.getState();
    const session = store.sessions.find((s) => s.id === targetId);
    if (!session || title === session.title) return;
    void store.renameSession(targetId, title).then(() => {
      const renameError = useSessionStore.getState().error;
      if (renameError) {
        // 2026-12-28 Issue #1768：列表非空不展示 error，重命名失败需 toast 反馈
        toastError(new Error(renameError.replace(/^Error:\s*/, "")));
      }
    });
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      handleRenameBlur();
    } else if (e.key === "Escape") {
      setEditingId(null);
      setEditTitle("");
    }
  };

  /**
   * #23：一键清理当前作用域内的空会话（0 条消息）。
   *
   * 走 `deleteChatSession` 逐条删除而非批删端点：空会话通常只有个位数，
   * 而逐条路径已处理"删的是当前会话 ⇒ 切到最近会话""清消息缓存""停挂起流"，
   * 批删端点不做这些收尾（清空历史是另有一套本地先清空的方案）。
   * 失败如实报告（不把部分失败当成功）。
   */
  const handleConfirmClearEmpty = async () => {
    const ids = emptyScopedSessions.map((s) => s.id);
    setShowClearEmptyConfirm(false);
    if (ids.length === 0 || clearingEmpty) return;
    setClearingEmpty(true);
    let failed = 0;
    for (const id of ids) {
      try {
        await deleteSession(id);
      } catch (e) {
        failed += 1;
        handleClientError(
          e,
          { module: "ui:session-sidebar", action: "clearEmptySession" },
          "warn",
        );
      }
    }
    setClearingEmpty(false);
    if (failed > 0) {
      toastError(
        new Error(t("chat.clearEmptySessionsFailed", { count: failed })),
      );
    } else {
      toastSuccess(t("chat.clearEmptySessionsDone", { count: ids.length }));
    }
  };

  const handleClearAll = () => {
    setShowClearConfirm(true);
  };

  const handleConfirmClearAll = () => {
    clearAllSessions();
    setShowClearConfirm(false);
  };

  const handleCancelClearAll = () => {
    setShowClearConfirm(false);
  };

  if (!isExpanded && !hoverExpanded) {
    return (
      <div
        onMouseEnter={() => setHoverExpanded(true)}
        className="bg-white dark:bg-gray-900 border-r border-gray-200 dark:border-gray-700 transition-all duration-300 flex flex-col w-12"
      >
        <div className="p-2 border-b border-gray-200 dark:border-gray-700 flex justify-center">
          <button
            onClick={toggleSidebar}
            className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg transition-colors"
            title={t("chat.expandSidebar")}
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 19l-7-7 7-7"
              />
            </svg>
          </button>
        </div>
        {/* 折叠态只作"图标 + 计数"缩略条；鼠标移入即切到展开态（见 hoverExpanded 注释） */}
        <div className="flex-1 flex flex-col items-center py-2 gap-2">
          <svg
            className="w-5 h-5 text-gray-400"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z"
            />
          </svg>
          {filteredSessions.length > 0 && (
            <span className="text-xs text-gray-400">
              {filteredSessions.length}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={panelRef}
      onMouseLeave={handlePanelMouseLeave}
      style={{ width: sidebarWidth }}
      className="relative bg-white dark:bg-gray-900 border-r border-gray-200 dark:border-gray-700 flex flex-col flex-shrink-0"
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700">
        <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300">
          {t("chat.sessionHistory")}
          {/* 2026-12-07：主展示只保留本模块会话数，总数放 tooltip（原 `131/138` 需额外解释） */}
          <span
            className="ml-1.5 text-[10px] font-normal text-gray-400 dark:text-gray-500"
            title={
              scopeProjectId
                ? t("chat.sessionListProjectScopeHint")
                : t("chat.sessionListScopeCountHint", {
                    total: sessions.length,
                  })
            }
            data-testid="session-list-scope-count"
          >
            {filteredSessions.length}
          </span>
        </h3>
        <div className="flex items-center gap-1">
          {/* 2026-11-05（A′）：临时对话移到「新建会话」入口旁（它本就是新建会话动作） */}
          <TemporarySessionToggle compact />
          <button
            onClick={handleNewSession}
            className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg transition-colors"
            title={t("chat.newSession")}
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
          </button>
          <button
            onClick={() => setManageMode((prev) => !prev)}
            className={`p-1 rounded-lg transition-colors ${
              manageMode
                ? "text-blue-500 bg-blue-50 dark:bg-blue-900/40 dark:text-blue-400"
                : "text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600"
            }`}
            title={manageMode ? t("chat.exitManage") : t("chat.manageSessions")}
            aria-label={
              manageMode ? t("chat.exitManage") : t("chat.manageSessions")
            }
            aria-pressed={manageMode}
            data-testid="session-manage-toggle"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
              />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg transition-colors"
            title={t("chat.importExternalSessions", "导入外部会话")}
            aria-label={t("chat.importExternalSessions", "导入外部会话")}
            data-testid="external-import-toggle"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 16V4m0 0l-4 4m4-4l4 4M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2"
              />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => setShowTrashModal(true)}
            className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg transition-colors"
            title="会话回收站"
            aria-label="会话回收站"
            data-testid="session-trash-toggle"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 7h16M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m-8 0l1 13h8l1-13M10 11v6m4-6v6"
              />
            </svg>
          </button>
          <button
            onClick={toggleSidebar}
            className="p-1 text-gray-400 hover:text-blue-500 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg transition-colors"
            title={t("chat.collapseSidebar")}
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5l7 7-7 7"
              />
            </svg>
          </button>
        </div>
      </div>

      {/* 搜索框 */}
      <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700">
        <input
          type="text"
          id="sidebar-search-input"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={t("chat.searchSessions")}
          className="w-full px-2 py-1 text-xs bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded focus:outline-none focus:ring-1 focus:ring-blue-500 text-gray-700 dark:text-gray-200 placeholder-gray-400"
        />
        {contentSearchError && debouncedQuery.trim() && (
          <div
            className="mt-1 text-[10px] text-amber-600 dark:text-amber-400"
            data-testid="session-search-content-error"
          >
            {contentSearchError}
          </div>
        )}
      </div>

      <RecoveryCandidatesPanel />

      {/* 过滤 tabs / chips（2026-12-07 P2-1：新增运行中 / 待审批 / 异常）
          2026-12-21：收窄内边距 + 隐藏滚动条 —— 5 个 tab 在 242px 侧栏内完整显示，
          不再出现常驻白色横向滚动条与「异常」被裁切（保留 overflow-x-auto 兜底极窄场景） */}
      <div className="flex items-center gap-0.5 px-2 py-1.5 border-b border-gray-200 dark:border-gray-700 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {(Object.keys(FILTER_LABELS) as SessionFilter[]).map((tab) => (
          <button
            key={tab}
            onClick={() => handleFilterChange(tab)}
            className={`px-1 py-0.5 text-[11px] rounded whitespace-nowrap shrink-0 transition-colors ${
              filterTab === tab
                ? "bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-400 font-medium"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
            }`}
            data-testid={`session-filter-${tab}`}
          >
            {t(FILTER_LABELS[tab])}
          </button>
        ))}
        {/* 2026-12-07：搜索时展示结果数；无搜索时展示空会话折叠开关 */}
        {debouncedQuery.trim() ? (
          <span
            className="ml-auto text-[10px] text-gray-400 dark:text-gray-500"
            data-testid="session-search-count"
          >
            {t("chat.searchResultCount", { count: filteredSessions.length })}
          </span>
        ) : emptyScopedSessions.length > 0 ? (
          <button
            type="button"
            onClick={() => setShowEmptySessions((v) => !v)}
            aria-pressed={showEmptySessions}
            title={t("chat.emptySessionsToggleHint")}
            className={`ml-auto px-2 py-0.5 text-xs rounded transition-colors ${
              showEmptySessions
                ? "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-medium"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
            }`}
            data-testid="empty-sessions-toggle"
          >
            {t("chat.emptySessionsToggle", {
              count: emptyScopedSessions.length,
            })}
          </button>
        ) : null}
      </div>

      {/* 2026-12-25：会话分区筛选（仅存在分区标签时显示） */}
      {availableSections.length > 0 && (
        <div className="flex items-center gap-1 px-2 py-1 border-b border-gray-200 dark:border-gray-700">
          <span className="text-[10px] text-gray-400 dark:text-gray-500 shrink-0">
            分区
          </span>
          <select
            value={sectionFilter}
            onChange={(e) => {
              setSectionFilter(e.target.value);
              writeSessionSectionFilter(window.localStorage, e.target.value);
            }}
            data-testid="session-section-filter"
            aria-label="按分区筛选会话"
            className="flex-1 min-w-0 text-[11px] bg-transparent text-gray-600 dark:text-gray-300 focus:outline-none"
          >
            <option value="all">全部分区</option>
            {availableSections.map((section) => (
              <option key={section} value={section}>
                #{section}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* 2026-12-07（P2-3）：批量管理工具栏 */}
      {manageMode && (
        <div className="px-3 py-1.5 border-b border-gray-200 dark:border-gray-700 space-y-1">
          <div className="flex items-center gap-2 text-[11px]">
            <button
              type="button"
              onClick={handleToggleSelectAll}
              className="text-gray-500 dark:text-gray-400 hover:text-blue-500 dark:hover:text-blue-400"
              data-testid="session-select-all"
            >
              {allVisibleSelected
                ? t("chat.clearSelection")
                : t("chat.selectAll")}
            </button>
            <span
              className="text-gray-400 dark:text-gray-500"
              data-testid="session-selected-count"
            >
              {t("chat.selectedCount", { count: selectedIds.size })}
            </span>
            <button
              type="button"
              onClick={() => setManageMode(false)}
              className="ml-auto text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
            >
              {t("chat.exitManage")}
            </button>
          </div>
          <div className="flex items-center gap-1">
            <input
              value={batchSectionInput}
              maxLength={40}
              onChange={(e) => setBatchSectionInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleBatchSetSection();
              }}
              placeholder={t(
                "chat.batchSectionPlaceholder",
                "分区（留空清除）",
              )}
              data-testid="batch-section-input"
              className="flex-1 min-w-0 px-1.5 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-600 dark:text-gray-300"
            />
            <button
              type="button"
              onClick={() => void handleBatchSetSection()}
              disabled={selectedIds.size === 0 || batchBusy}
              data-testid="batch-section-apply"
              className="px-2 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchSectionApply", "应用分区")}
            </button>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void handleBatchPin()}
              disabled={selectedIds.size === 0 || batchBusy}
              className="px-2 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchPin")}
            </button>
            <button
              type="button"
              onClick={handleBatchExport}
              disabled={selectedIds.size === 0 || batchBusy}
              className="px-2 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchExport")}
            </button>
            <button
              type="button"
              onClick={() => setConfirmBatchDelete(true)}
              disabled={selectedIds.size === 0 || batchBusy}
              className="px-2 py-0.5 text-[11px] rounded border border-red-200 dark:border-red-800 text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchDelete")}
            </button>
          </div>
        </div>
      )}

      {/* 2026-12-07（P1-1）：分组视图切换（项目作用域 / 无项目数据时不显示） */}
      {!scopeProjectId &&
        (hasProjectGroups || availableSections.length > 0) && (
          <div className="flex items-center gap-1 px-3 py-1 border-b border-gray-200 dark:border-gray-700">
            {(
              [
                "time",
                ...(hasProjectGroups ? (["project"] as const) : []),
                ...(availableSections.length > 0 ? (["section"] as const) : []),
              ] as SessionGroupMode[]
            ).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => handleGroupModeChange(mode)}
                aria-pressed={groupMode === mode}
                className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                  groupMode === mode
                    ? "bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 font-medium"
                    : "text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"
                }`}
                data-testid={`session-group-mode-${mode}`}
              >
                {mode === "time"
                  ? t("chat.groupByTime")
                  : mode === "project"
                    ? t("chat.groupByProject")
                    : t("chat.groupBySection", "按分区")}
              </button>
            ))}
          </div>
        )}

      {/* 切换加载指示器 */}
      {switching && (
        <div className="h-0.5 bg-gradient-to-r from-blue-500 to-blue-300 animate-pulse" />
      )}

      <div
        ref={listContainerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto p-2"
        data-testid="session-list-scroll"
      >
        {!contextReady && sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <div className="w-8 h-8 border-2 border-blue-400 border-t-transparent rounded-full animate-spin mb-2" />
            <p className="text-sm text-gray-400">{t("common.loading")}</p>
          </div>
        ) : filterTab === "archived" && archivedError ? (
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <p className="text-sm text-red-400 dark:text-red-500">
              {t("chat.sessionLoadFailed")}
            </p>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-1 max-w-[240px] break-all">
              {archivedError}
            </p>
            <button
              onClick={() =>
                setArchivedRefreshNonce((value) => value + 1)
              }
              className="mt-3 px-3 py-1 text-xs text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 border border-blue-300 dark:border-blue-700 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20"
            >
              {t("common.retry")}
            </button>
          </div>
        ) : error && sessions.length === 0 ? (
          // P2-6：加载异常与"首次无会话"区分——请求抛错时不再误显示"暂无会话"
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <svg
              className="w-10 h-10 text-red-400 dark:text-red-500 mb-2"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
              />
            </svg>
            <p className="text-sm text-red-400 dark:text-red-500">
              {t("chat.sessionLoadFailed")}
            </p>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-1 max-w-[240px] break-all">
              {error}
            </p>
            <button
              onClick={() => void loadSessions()}
              className="mt-3 px-3 py-1 text-xs text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 border border-blue-300 dark:border-blue-700 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20"
            >
              {t("common.retry")}
            </button>
          </div>
        ) : sessions.length === 0 ||
          (filteredSessions.length === 0 && !debouncedQuery.trim()) ? (
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <svg
              className="w-10 h-10 text-gray-300 dark:text-gray-600 mb-2"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z"
              />
            </svg>
            <p className="text-sm text-gray-400 dark:text-gray-500">
              {t("chat.noSessions")}
            </p>
            <p className="text-xs text-gray-300 dark:text-gray-600 mt-1">
              {t("chat.createSessionHint")}
            </p>
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="px-3 py-4 text-center">
            <p className="text-xs text-gray-400">{t("chat.noResults")}</p>
            <p className="text-xs text-blue-500 dark:text-blue-400 mt-1">
              {t("chat.searchSessionsHint")}
            </p>
          </div>
        ) : (
          <div
            style={
              useVirtualScroll
                ? {
                    height: virtualList.totalHeight,
                    position: "relative",
                  }
                : undefined
            }
          >
            <div
              style={
                useVirtualScroll
                  ? { transform: `translateY(${virtualList.offsetY}px)` }
                  : undefined
              }
            >
              {virtualList.visibleItems.map((row) =>
                row.kind === "group" ? (
                  <div
                    key={row.key}
                    ref={
                      useVirtualScroll
                        ? (el) => measureItem(row.key, el)
                        : undefined
                    }
                  >
                    {/* §4.3-9：项目分组标题（点击折叠/展开） */}
                    <button
                      type="button"
                      onClick={() => toggleGroup(row.wsId)}
                      aria-expanded={!collapsedGroups.has(row.wsId)}
                      title={row.name}
                      className="w-full flex items-center gap-1.5 px-2 py-1 mt-1 text-xs font-medium text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-md transition-colors"
                    >
                      <svg
                        className={`w-3 h-3 shrink-0 transition-transform ${collapsedGroups.has(row.wsId) ? "" : "rotate-90"}`}
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M9 5l7 7-7 7"
                        />
                      </svg>
                      <span className="truncate">{row.name}</span>
                      <span className="ml-auto text-[10px] text-gray-400 dark:text-gray-500">
                        {row.count}
                      </span>
                    </button>
                  </div>
                ) : (
                  <div
                    key={row.key}
                    ref={
                      useVirtualScroll
                        ? (el) => measureItem(row.key, el)
                        : undefined
                    }
                  >
                    <SessionListItem
                      session={row.session}
                      isActive={currentSession?.id === row.session.id}
                      isEditing={editingId === row.session.id}
                      editTitle={editTitle}
                      pinned={isPinned(row.session.id)}
                      isDreamProcessed={dreamProcessedIds.has(row.session.id)}
                      contentHit={contentHitSessionIds.has(row.session.id)}
                      contentSnippet={contentHitSnippets.get(row.session.id)}
                      searchQuery={debouncedQuery}
                      keyboardActive={activeResultId === row.session.id}
                      manageMode={manageMode}
                      selected={selectedIds.has(row.session.id)}
                      onToggleSelect={handleToggleSelect}
                      activeCronTasks={sessionCronTasks[row.session.id]}
                      streamState={
                        pausedStreams[row.session.id]
                          ? "paused"
                          : streamControllers[row.session.id]
                            ? "streaming"
                            : null
                      }
                      getSourceLabel={getSourceLabel}
                      onSwitch={handleSwitchSession}
                      onDoubleClick={handleDoubleClick}
                      onEditTitleChange={setEditTitle}
                      onEditBlur={handleRenameBlur}
                      onEditKeyDown={handleRenameKeyDown}
                      onDelete={handleDeleteSession}
                      onContextMenu={handleContextMenu}
                      onOpenMenu={handleOpenMenuFromButton}
                    />
                  </div>
                ),
              )}
            </div>
          </div>
        )}
        {/* P2-4：分页加载更多（搜索态会自动补齐剩余页，不显示此按钮） */}
        {hasMoreSessions && !debouncedQuery.trim() && (
          <button
            type="button"
            onClick={() => void loadMoreSessions()}
            disabled={loadingMoreSessions}
            className="w-full mt-1 px-2 py-1.5 text-xs text-blue-500 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-lg transition-colors disabled:opacity-50"
            data-testid="session-load-more"
          >
            {loadingMoreSessions
              ? t("common.loading")
              : t("chat.loadMoreSessions")}
          </button>
        )}
      </div>

      {/* 方案 1（渐进 UI）：本地列表已提前清空、批删请求仍在后台进行 ⇒ 显示进行中提示 */}
      {clearingCount > 0 && (
        <div className="px-3 py-2 border-t border-gray-200 dark:border-gray-700 flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
          <svg
            className="w-3.5 h-3.5 shrink-0 animate-spin text-blue-500 dark:text-blue-400"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M4 12a8 8 0 018-8"
            />
          </svg>
          <span className="truncate">
            {t("chat.clearingSessions", { count: clearingCount })}
          </span>
        </div>
      )}

      {(sessions.length > 0 || emptyScopedSessions.length > 0) && (
        <div className="p-2 border-t border-gray-200 dark:border-gray-700">
          {/* #23：空会话一键清理（默认折叠的空壳会话，用户确认后删除） */}
          {emptyScopedSessions.length > 0 && (
            <button
              onClick={() => setShowClearEmptyConfirm(true)}
              disabled={clearingEmpty}
              className="w-full flex items-center justify-center gap-1 px-3 py-1.5 text-xs text-amber-600 hover:text-amber-700 dark:text-amber-400 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/20 rounded-lg transition-colors disabled:opacity-50"
              data-testid="clear-empty-sessions"
            >
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                />
              </svg>
              {t("chat.clearEmptySessions", {
                count: emptyScopedSessions.length,
              })}
            </button>
          )}
          {sessions.length > 0 && manageMode && (
            <button
              onClick={handleClearAll}
              className="w-full flex items-center justify-center gap-1 px-3 py-1.5 text-xs text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg transition-colors"
            >
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                />
              </svg>
              {t("chat.clearHistory")}
            </button>
          )}
        </div>
      )}

      {/* 删除会话确认对话框 */}
      <SessionHistoryConfirmDialogs
        deleteTarget={deleteTarget}
        deleteTargetTitle={
          sessions.find((s) => s.id === deleteTarget)?.title ||
          t("chat.untitledSession")
        }
        onConfirmDelete={() => void handleConfirmDelete()}
        onCancelDelete={handleCancelDelete}
        showClearEmptyConfirm={showClearEmptyConfirm}
        emptyCount={emptyScopedSessions.length}
        onConfirmClearEmpty={() => void handleConfirmClearEmpty()}
        onCancelClearEmpty={() => setShowClearEmptyConfirm(false)}
        showClearConfirm={showClearConfirm}
        onConfirmClearAll={handleConfirmClearAll}
        onCancelClearAll={handleCancelClearAll}
        confirmBatchDelete={confirmBatchDelete}
        selectedCount={selectedIds.size}
        onConfirmBatchDelete={() => void handleConfirmBatchDelete()}
        onCancelBatchDelete={() => setConfirmBatchDelete(false)}
      />

      {/* 右键上下文菜单 */}
      {contextMenu && (
        <SessionContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          sessionId={contextMenu.sessionId}
          isPinned={isPinned(contextMenu.sessionId)}
          onRename={handleRenameFromMenu}
          onCopyId={handleCopyIdFromMenu}
          onCopyReference={handleCopyReferenceFromMenu}
          onExport={handleExportSession}
          onExportTranscript={handleExportTranscript}
          onExportTranscriptMarkdown={handleExportTranscriptMarkdown}
          onTogglePin={handlePinSession}
          onCompact={handleCompact}
          onShowDetail={handleShowDetail}
          isArchived={isArchived(contextMenu.sessionId)}
          onToggleArchive={handleToggleArchive}
          isAbnormal={(() => {
            const target = sessions.find((s) => s.id === contextMenu.sessionId);
            return target ? isAbnormalSession(target) : false;
          })()}
          onRecoverStale={(sessionId) => void handleRecoverStale(sessionId)}
        />
      )}

      {/* 会话详情弹窗 */}
      {detailSession && (
        <SessionDetailModal
          session={detailSession}
          onClose={() => setDetailSessionId(null)}
        />
      )}
      {/* 2026-12-26：外部 Agent 会话导入 */}
      <SessionTrashModal
        open={showTrashModal}
        onClose={() => setShowTrashModal(false)}
      />
      <ExternalImportModal
        open={showImportModal}
        onClose={() => setShowImportModal(false)}
      />
      {/* 2026-12-07（P2-2）：拖拽调整宽度（220–320px，偏好持久化） */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("chat.resizeSidebar")}
        onPointerDown={startResize}
        className="absolute right-0 top-0 z-20 h-full w-1 cursor-col-resize hover:bg-blue-400/50 transition-colors"
        data-testid="session-sidebar-resize-handle"
      />
    </div>
  );
}

export default SessionHistorySidebar;
