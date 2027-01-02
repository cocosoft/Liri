/**
 * Session Slice — 统一会话管理（SessionHub）+ 旧 sessionStore 状态
 *
 * 两套数据并存于 rootStore，由 sessionStore.ts 薄封装层对外暴露旧 API。
 * 所有功能模块（chat/media/office/calendar/translation/knowledge）的交互记录
 * 统一存储，按 worktree 隔离。
 */

import type { StateCreator } from "zustand";
// i18n：取 i18next **默认单例**（与 `i18n/index.ts` 同一个实例，启动时已 init）。
// 刻意不 import `@/i18n`：该模块 import react-i18next，在测试环境与 setup 的
// `vi.mock("react-i18next")` 工厂形成循环等待（TR-15 实测挂起 >105s）。
import i18n from "i18next";
import type { SessionRecord, SessionContext } from "./types";
import { isModuleScopeWorkspaceId } from "./moduleContextSlice";
import type { RootState } from "./index";
import type { Message, Session } from "@/types";
import { createLogger } from "@/utils/logger";
import { useModelSwitchStore } from "../modelSwitchStore";
import { chatCoordinator } from "@/stores/chat/chatCoordinator";
import { isProjectEntityId } from "@/stores/selectors";
import { bumpClientSessionEpoch } from "../chat/sessionScope";
import {
  buildHubSyncRecords,
  resolveSessionModuleType,
  resolveSessionProjectId,
  applyLoadedConversation,
  clearConversationState,
} from "./sessionSliceHelpers";

const logger = createLogger("root-store:sessionSlice");

// P1-2 修复：会话切换序号。快速连点不同会话时，两次 switchChatSession 并行执行，
// 慢的请求后完成却无条件 set currentSessionId 覆盖最新目标（乱序覆盖竞态）。
// 每次切换取递增序号，写入状态前校验"本次仍是最新一次切换"，过期切换直接丢弃。
let _switchSeq = 0;

// G1 竞态修复：当前进行中的切换目标（供 deleteChatSession 判断"删除的是否为切换目标"）。
// 仅删除切换目标才需使其过期；删除其他会话不应误丢弃用户刚点的切换。
let _activeSwitchTarget: string | null = null;

// G2 竞态修复：进行中的"新建会话"Promise——快速双击"新建"时第二次调用复用同一
// Promise，避免并发创建两个会话（接口类型 Promise<Session> 保持不变）。
let _pendingCreate: Promise<Session> | null = null;

// N8 极致稳妥修复：恢复操作版本号——并发多个 restore 时新恢复抢占旧恢复，
// 旧恢复在任一 await 点校验失败即放弃，杜绝"旧恢复完成覆盖新目标"。
let _restoreSeq = 0;

/**
 * M1-T1.3（2026-08-31）：列表排序保护——置顶会话优先，其余按 updatedAt 降序。
 * pinned 源自后端 metadata.pinned（pinned-only PATCH 不 touch updatedAt），
 * 置顶/取消操作本身不会导致非置顶会话重排。
 */
function sortSessionsForList(sessions: Session[]): Session[] {
  const byUpdatedAtDesc = (a: Session, b: Session) =>
    new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  const pinned = sessions.filter((s) => s.pinned).sort(byUpdatedAtDesc);
  const normal = sessions.filter((s) => !s.pinned).sort(byUpdatedAtDesc);
  return [...pinned, ...normal];
}

/**
 * 2026-12-07（P2-4）：列出会话分页大小。
 *
 * 取 100 而非 50：当前本机约 130 条，首屏 100 条已接近原有体验，
 * 「加载更多」只在真正偏大的历史（>100）出现；后续可随数据量再调。
 */
const SESSION_LIST_PAGE_SIZE = 100;

// BUG-6 修复：loadChatSessions 的 isLoading 超时兜底——
// fetchWithRetry 最坏 3 次重试约 90s+，期间 isLoading 恒 true，SSE 触发的列表刷新
// 全部被早退拦截（删除会话残留、标题不更新）。记录加载开始时间，超过
// LOAD_TIMEOUT_MS 强制复位 isLoading 并允许下一次刷新继续。
const LOAD_TIMEOUT_MS = 10_000;
let loadStartedAt = 0;
/** T-2/A2 修复（2026-08-23）：isLoading 期间到达的刷新请求排队标记，加载完成后重跑一次 */
let _pendingSessionRefresh = false;
/** F10（2026-08-25）：排队节流窗口——SSE 高频事件（session:*) 多次触发只排队一次 */
const REFRESH_THROTTLE_MS = 500;
let _lastPendingRefreshAt = 0;

/**
 * E1 修复：切换被丢弃时，将 chat store 消息恢复为当前有效会话（currentSessionId）的内容。
 * 被丢弃的切换已执行 loadMessages(B) 把 B 的消息写入 store，但 currentSessionId 未变
 * → 出现"消息区显示被丢弃目标内容、侧栏高亮不一致"的短暂窗口。读取当前有效会话
 * 消息（缓存优先）恢复一致；无有效会话则清空。
 *
 * N8 极致稳妥：快照 + 版本号守卫 + 并发抢占（4 层防御）——
 * ① 快照当前会话/切换序号/恢复版本号；② 每个 await 点（动态 import、缓存、网络）
 * 后校验三者均未变化，把窗口压缩到"校验通过 → loadMessages"之间的同步代码
 * （零 await，无窗口）；③ 并发 restore 由 _restoreSeq 抢占；④ 期间任何新切换/新建/
 * 删除（都会 _switchSeq++）使恢复作废——恢复是"为被丢弃的切换善后"，期间发生新动作
 * 就该让位。
 */
async function restoreMessagesToCurrentSession(
  get: () => RootState,
): Promise<void> {
  // ① 快照：目标会话 + 切换序号 + 恢复版本号（三者任一变化 → 放弃本次恢复）
  const curId = get().currentSessionId;
  const switchSeqSnapshot = _switchSeq;
  const mySeq = ++_restoreSeq;
  const stillCurrent = (): boolean =>
    _restoreSeq === mySeq && // 没有被更新的恢复抢占
    get().currentSessionId === curId && // 会话没有变
    _switchSeq === switchSeqSnapshot; // 期间没有新切换/新建/删除开始
  try {
    const { sessionService } = await import("@/services/sessionService");
    if (!stillCurrent()) return; // ② await 后校验 1
    if (curId) {
      const { _getCachedMessages } = await import("@/stores/chat");
      if (!stillCurrent()) return; // ③ await 后校验 2
      const cached = _getCachedMessages(curId);
      if (cached) {
        if (!stillCurrent()) return;
        await chatCoordinator.loadMessages(cached, curId);
        // 缓存为全量消息，无更早历史
        const { useChatStore } = await import("@/stores/chat");
        useChatStore.getState().setHasOlder(false);
        useChatStore.getState().setOldestSeq(null);
        useChatStore.getState().setHistoryPaging(null, null);
      } else {
        // M2-3：优先从 events 派生，回退到 legacy messages
        // KB-LONG-SESSION（2026-08-29）：长会话分页——传 limit 触发后端分页，
        // hasMore=true 时前端显示"加载更早消息"（阈值：超过 MESSAGE_PAGE_LIMIT 才分页）
        const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
          await import("@/stores/chat/chat-message-actions");
        const { messages, hasMore, nextCursor, projectionRevision } =
          await sessionService.loadConversation(
            curId,
            // #27：按可见条目预算取首屏（工具记录不占预算）
            { limit: MESSAGE_PAGE_LIMIT, maxVisible: MESSAGE_PAGE_VISIBLE },
          );
        if (!stillCurrent()) return; // ④ 网络 await 后校验（关键窗口）
        await chatCoordinator.loadMessages(messages, curId);
        const { useChatStore } = await import("@/stores/chat");
        useChatStore.getState().setHasOlder(hasMore);
        // 游标存后端分页边界（分页结果首条），供"加载更早"续拉
        useChatStore
          .getState()
          .setOldestSeq(
            hasMore
              ? (messages[0]?.firstEventSeq ??
                  messages[0]?.lastEventSeq ??
                  null)
              : null,
          );
        useChatStore
          .getState()
          .setHistoryPaging(nextCursor ?? null, projectionRevision ?? null);
      }
    } else {
      await chatCoordinator.clearMessages().catch(() => {});
      const { useChatStore } = await import("@/stores/chat");
      useChatStore.getState().setHasOlder(false);
      useChatStore.getState().setOldestSeq(null);
      useChatStore.getState().setHistoryPaging(null, null);
    }
  } catch {
    // @ignore-catch — 加载会话失败时回退清空内容，避免展示旧数据
    // P1-17：加载失败也只清理"仍未切换"的当前会话；期间已切走则不得清空新会话
    if (!stillCurrent()) return;
    await chatCoordinator.clearMessages().catch(() => {});
    if (!stillCurrent()) return;
    const { useChatStore } = await import("@/stores/chat");
    useChatStore.getState().setHasOlder(false);
    useChatStore.getState().setOldestSeq(null);
    useChatStore.getState().setHistoryPaging(null, null);
  }
}

// ─── Slice 接口 ────────────────────────────────────────

export interface SessionSlice {
  // ── 新 SessionHub 字段 ──
  /** 所有会话记录（Record 保证 O(1) 按 ID 查找，JSON 持久化兼容） */
  sessions: Record<string, SessionRecord>;

  /** 当前活跃会话 ID */
  currentSessionId: string | null;

  /** A1 临时对话：当前临时会话对象（不入 chatSessions，单独持有以保证
   *  currentSession 可解析；后端 listSessions 已排除 temporary 会话） */
  currentTempSession: Session | null;

  /** 用户自定义的模块排序（模块 type 数组） */
  moduleOrder: string[];

  /** 加载/操作错误 */
  error: string | null;

  /** 是否正在加载 */
  isLoading: boolean;

  /**
   * 是否至少完成过一次会话列表加载（2026-12-21）。
   * 初始化前 `isLoading` 仍为 false ⇒ `useAutoCreateSession` 会抢先调用
   * `getOrCreateSession`：此时 `chatSessions` 为空，回退分支找不到最近会话，
   * 直接创建 2 个仅存在于前端的幽灵 `sess-*`（StrictMode 双执行）。
   */
  chatSessionsInitialized: boolean;

  // ── 旧 sessionStore 兼容字段 ──
  /** 旧 Session[] 格式（sessionStore 镜像源，来自 sessionService.list()） */
  chatSessions: Session[];

  /** 会话切换中（UI loading 指示器） */
  switching: boolean;

  /**
   * 方案 1（渐进 UI）：清空历史进行中的**目标会话数**（0 = 空闲）。
   * 本地列表已提前清空、批删请求在后台继续 ⇒ 该计数驱动"正在删除 N 个会话…"提示。
   */
  clearingCount: number;

  // ── P2-4（2026-12-07）：会话列表分页 ──
  /** 已从列表接口加载的条数（不含为解析当前会话而单独合并的项） */
  chatSessionsLoadedCount: number;
  /** 后端按作用域统计的会话总数 */
  chatSessionsTotal: number;
  /** 是否还有未加载的会话 */
  sessionsHasMore: boolean;
  /** 正在加载更多会话 */
  loadingMoreSessions: boolean;

  // ─── SessionHub 动作 ───
  createSession: (
    moduleType: string,
    title?: string,
    id?: string,
    workspaceIdOverride?: string,
  ) => string;
  switchSession: (sessionId: string) => void;
  deleteSession: (sessionId: string) => void;
  renameSession: (id: string, title: string) => void;
  updateSessionContext: (id: string, updates: Partial<SessionContext>) => void;
  getOrCreateSession: (moduleType: string, title?: string) => string;
  getSessionsByWorkspace: (workspaceId: string) => SessionRecord[];
  getSessionsByModule: (moduleType: string) => SessionRecord[];
  /** M1-T1.3：置顶/取消置顶（持久化到后端 metadata.pinned） */
  togglePin: (id: string) => Promise<void>;
  isPinned: (id: string) => boolean;

  // ─── 旧 sessionStore 兼容动作（异步，调用 sessionService）───
  /** 从后端加载会话列表 + 当前会话 */
  loadChatSessions: () => Promise<void>;
  /** P2-4：加载下一页会话并合并（侧栏「加载更多」） */
  loadMoreChatSessions: () => Promise<void>;
  /** P2-4：加载剩余全部会话（全文搜索需要覆盖未加载历史时使用） */
  loadAllChatSessions: () => Promise<void>;
  /** 创建新会话（调用 sessionService.create，联动 chatStore） */
  createChatSession: (
    title: string,
    opts?: { temporary?: boolean; workMode?: "plan" | "do" },
  ) => Promise<Session>;
  /** 切换会话（停止流、flush、加载消息、恢复模型、联动工作空间） */
  switchChatSession: (id: string) => Promise<void>;
  /** 删除会话 */
  deleteChatSession: (id: string) => Promise<void>;
  /** 重命名会话 */
  renameChatSession: (id: string, title: string) => Promise<void>;
  /** 清空所有会话 */
  clearAllChatSessions: () => Promise<void>;
  /**
   * 轻量 upsert：把**后端已建、前端列表尚未收录**的会话并进 `chatSessions`
   *（`/fork` 分支等路径用；详见实现处注释）
   */
  upsertChatSession: (session: Session) => void;
}

// ─── Slice 实现 ────────────────────────────────────────

export const createSessionSlice: StateCreator<
  RootState,
  [],
  [],
  SessionSlice
> = (set, get) => ({
  // ── 初始状态 ──
  sessions: {},
  currentSessionId: null,
  currentTempSession: null,
  moduleOrder: [
    "chat",
    "media",
    "office",
    "calendar",
    "translation",
    "knowledge",
  ],
  error: null,
  isLoading: false,
  chatSessionsInitialized: false,
  chatSessions: [],
  switching: false,
  clearingCount: 0,
  chatSessionsLoadedCount: 0,
  chatSessionsTotal: 0,
  sessionsHasMore: false,
  loadingMoreSessions: false,

  // ─── SessionHub 动作 ────────────────────────────────

  createSession: (moduleType, title, overrideId, workspaceIdOverride) => {
    const wtId = workspaceIdOverride ?? get().currentWorkspaceId;
    const id =
      overrideId ??
      `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();

    let context: SessionContext;
    switch (moduleType) {
      case "media":
        context = { moduleType: "media", prompt: "" };
        break;
      case "office":
        context = { moduleType: "office", fileRef: "" };
        break;
      case "calendar":
        context = { moduleType: "calendar" };
        break;
      case "translation":
        context = { moduleType: "translation", sourceLang: "", targetLang: "" };
        break;
      case "knowledge":
        context = { moduleType: "knowledge" };
        break;
      default:
        context = { moduleType: "chat" };
    }

    const session: SessionRecord = {
      id,
      moduleType,
      // N-63（2026-09-20）：`currentWorkspaceId` 对非 project 模块是**模块作用域标识**
      // （`chat`/`office`/`media`…，见 `resolveWorkspaceId`），不能当作会话的工作区归属
      // ⇒ 归一为空串（"无工作区"），避免 `workspaceId` 语义污染
      workspaceId: isModuleScopeWorkspaceId(wtId) ? "" : (wtId ?? ""),
      title: title ?? `新${getNameByModuleType(moduleType)}`,
      createdAt: now,
      updatedAt: now,
      context,
    };

    set((state) => ({
      sessions: { ...state.sessions, [id]: session },
      currentSessionId: overrideId ? state.currentSessionId : id,
    }));

    logger.info("会话创建", { sessionId: id, moduleType, workspaceId: wtId });
    return id;
  },

  switchSession: (sessionId) => {
    if (!get().sessions[sessionId]) {
      logger.warn("切换会话失败：会话不存在", { sessionId });
      return;
    }
    set({ currentSessionId: sessionId });
    logger.info("会话切换", { sessionId });
  },

  deleteSession: (sessionId) => {
    const { [sessionId]: _removed, ...rest } = get().sessions;
    set((state) => ({
      sessions: rest,
      currentSessionId:
        state.currentSessionId === sessionId ? null : state.currentSessionId,
    }));
    logger.info("会话删除", { sessionId });
  },

  renameSession: (id, title) => {
    set((state) => {
      const sess = state.sessions[id];
      if (!sess) return state;
      return {
        sessions: {
          ...state.sessions,
          [id]: { ...sess, title, updatedAt: Date.now() },
        },
      };
    });
  },

  updateSessionContext: (id, updates) => {
    set((state) => {
      const sess = state.sessions[id];
      if (!sess) return state;
      return {
        sessions: {
          ...state.sessions,
          [id]: {
            ...sess,
            context: { ...sess.context, ...updates } as SessionContext,
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  getOrCreateSession: (moduleType, title) => {
    const wtId = get().currentWorkspaceId;
    const wt = wtId ? get().worktrees[wtId] : undefined;

    // P1-3 修复：chat 模块直接复用当前会话。
    // 真实 chat 会话在 Hub 中的 workspaceId 是 ""（非项目会话后端不写
    // metadata.workspaceId，flattenSession 得到 undefined，loadChatSessions 用
    // `?? ""` 兜底），原逻辑按 workspaceId === "chat" 匹配永远失败，
    // 导致每次回 /chat 都新建一个仅存在于前端 Hub 的幽灵会话（sess-*，
    // persist 后永久累积），并把 currentSessionId 指向它 → 标题栏丢失会话。
    if (moduleType === "chat") {
      const currentId = get().currentSessionId;
      if (currentId) {
        const current = get().chatSessions.find((s) => s.id === currentId);
        // N5 修复：仅当当前会话属于 chat 模块才复用——项目会话（workspaceId 非空 /
        // Hub moduleType 为 project）也在 chatSessions 中，直接复用会导致 /chat 页
        // 显示项目会话、侧栏无高亮、消息区空白。
        const hubType = get().sessions[currentId]?.moduleType;
        const isChatSession =
          current &&
          (hubType === "chat" ||
            (hubType === undefined && !current.workspaceId));
        if (isChatSession) {
          logger.debug("getOrCreateSession:复用当前 chat 会话", {
            moduleType,
            sessionId: currentId,
            workspaceId: current?.workspaceId ?? null,
            hubType,
          });
          return currentId;
        }
        // N5 拦截：当前会话存在但不是 chat 模块（项目会话等），记录便于排查
        logger.info("getOrCreateSession:当前会话非 chat 模块，回退最近会话", {
          moduleType,
          currentSessionId: currentId,
          workspaceId: current?.workspaceId ?? null,
          hubType,
        });
      }
      // N2 修复：当前会话无效（如项目页同步 switchSession 把
      // currentSessionId 指向项目会话，或指向已删除会话）→ 回退到 chatSessions
      // 最近会话（loadChatSessions 已按 updatedAt 降序），而非 fallthrough 新建
      // 幽灵会话——原实现导致项目页回 /chat 时 header 空白 + 幽灵记录累积。
      // N7 修复：回退目标必须是 chat 会话——chatSessions 来自 /v1/sessions 全量
      // 列表（含项目会话），若最近活跃的是项目会话，回退会指向它导致 /chat 页
      // 显示项目会话内容、侧栏（按 chat 过滤）无高亮。
      const latest = get().chatSessions.find(
        (s) =>
          !s.workspaceId &&
          (get().sessions[s.id]?.moduleType ?? "chat") === "chat",
      );
      if (latest) {
        set({ currentSessionId: latest.id });
        // BUG-1 修复：回退时同步加载该会话消息到 chat store——原实现只设
        // currentSessionId + fire-and-forget 同步后端，未加载消息 → 消息区仍显示
        // 项目会话旧消息（ChatMessageList 只按 messages.length 渲染，不校验
        // session_id 与 currentSessionId 一致性），与标题/侧栏高亮错位。
        // 与 switchChatSession 的 ③ 步一致（缓存优先；回退分支为同步函数，
        // 故 fire-and-forget 不阻塞导航）。N5 的 switch 同步一并保留。
        void (async () => {
          // R2 修复（复查 BUG-1 闭环）：加载消息加版本守卫——快照进入时的
          // _switchSeq，loadMessages 前校验未变化（与 restoreMessagesToCurrentSession
          // 的 N8 守卫同思路）。否则用户在网络加载期间点侧栏切到会话 B，
          // A 的 getMessages 后完成 → loadMessages(A) 覆盖 store →
          // currentSessionId=B 但消息区显示 A（BUG-1 同症状、不同路径）。
          const switchSeqSnapshot = _switchSeq;
          try {
            const { sessionService } =
              await import("@/services/sessionService");
            sessionService.switch(latest.id).catch(() => {});
            const { _getCachedMessages } = await import("@/stores/chat");
            const cached = _getCachedMessages(latest.id);
            // M2-3：优先从 events 派生，回退到 legacy messages
            const messages =
              cached ??
              (
                await (async () => {
                  const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
                    await import("@/stores/chat/chat-message-actions");
                  return sessionService.loadConversation(latest.id, {
                    limit: MESSAGE_PAGE_LIMIT,
                    maxVisible: MESSAGE_PAGE_VISIBLE,
                  });
                })()
              ).messages;
            // R2：期间发生新切换/新建/删除（都会 _switchSeq++）→ 放弃本次加载
            if (_switchSeq !== switchSeqSnapshot) return;
            await chatCoordinator.loadMessages(messages, latest.id);
            const { useChatStore } = await import("@/stores/chat");
            useChatStore.getState().setHasOlder(false);
            useChatStore.getState().setOldestSeq(null);
            useChatStore.getState().setHistoryPaging(null, null);
          } catch (e) {
            logger.warn("getOrCreateSession:回退加载消息失败", {
              sessionId: latest.id,
              error: String(e),
            });
          }
        })();
        logger.info("getOrCreateSession:回退到最近 chat 会话", {
          moduleType,
          sessionId: latest.id,
          title: latest.title,
          workspaceId: latest.workspaceId ?? null,
        });
        return latest.id;
      }
    }

    // 系统 worktree（chat 或 module）：复用该 worktree 下的当前模块会话，
    // 避免每次进入 /chat 等页面重复创建空会话
    if (wt?.workspaceSource === "system") {
      const existing = Object.values(get().sessions).find(
        (s) => s.workspaceId === wtId && s.moduleType === moduleType,
      );
      if (existing) {
        set({ currentSessionId: existing.id });
        logger.debug("getOrCreateSession:复用系统 worktree 会话", {
          moduleType,
          sessionId: existing.id,
          workspaceId: wtId,
        });
        return existing.id;
      }
    }

    // 用户项目 worktree（workspaceSource === "user"）：**先复用，再创建**。
    //
    // N-64（2026-09-20）：本分支原为"直接新建"，而 `useAutoCreateSession` 挂在 App 级、
    // 依赖 `[location.pathname, location.search]` ⇒ **每次导航到项目页都会触发一次**
    // ⇒ 每次进入都凭空多一个空会话（id `sess-*`、标题 `新project`），且该分支**不落库**
    // ⇒ 后端列表无此记录 ⇒ 与 N-63 的"Hub 以服务端为准"叠加后形成"建了就被清、再进再建"的循环。
    // 现与上方系统 worktree 分支对称：同 worktree + 同 moduleType 已有会话则复用。
    const existingProjectSession = Object.values(get().sessions)
      .filter((s) => s.workspaceId === wtId && s.moduleType === moduleType)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (existingProjectSession) {
      set({ currentSessionId: existingProjectSession.id });
      logger.debug("getOrCreateSession:复用项目 worktree 会话", {
        moduleType,
        sessionId: existingProjectSession.id,
        workspaceId: wtId,
      });
      return existingProjectSession.id;
    }

    // 模块作用域会话（office/media/calendar/translation/knowledge）：
    // createSession 时 workspaceId 已归一为空串（N-63），而这里 wtId 是模块名本身
    // （"office" 等）⇒ 上方按 workspaceId === wtId 复用永远匹配不到，导致每次进入模块
    // 都新建幽灵会话（dev StrictMode 双建 2 条）且上次模块上下文（如 office fileRef）
    // 永远无法恢复。按 moduleType 复用最近一条无工作区归属的会话。
    if (isModuleScopeWorkspaceId(wtId) && moduleType !== "chat") {
      const existingModuleSession = Object.values(get().sessions)
        .filter((s) => s.moduleType === moduleType && !s.workspaceId)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (existingModuleSession) {
        set({ currentSessionId: existingModuleSession.id });
        logger.debug("getOrCreateSession:复用模块作用域会话", {
          moduleType,
          sessionId: existingModuleSession.id,
        });
        return existingModuleSession.id;
      }
    }

    // 项目下确无会话时才创建（正常路径下"首个会话"由 ProjectsPage.init() 经落库创建；
    // 此处保留本地创建作为兜底，避免 UI 无会话可用）
    logger.debug("getOrCreateSession:创建新会话", {
      moduleType,
      workspaceId: wtId,
      title: title ?? null,
    });
    return get().createSession(moduleType, title);
  },

  getSessionsByWorkspace: (workspaceId) =>
    Object.values(get().sessions).filter((s) => s.workspaceId === workspaceId),

  getSessionsByModule: (moduleType) =>
    Object.values(get().sessions).filter((s) => s.moduleType === moduleType),

  // M1-T1.3（2026-08-31）：置顶持久化——原内存态 pinnedSessionIds 收敛为
  // 后端 metadata.pinned（pinned-only PATCH，后端不 touch updatedAt）。
  // 失败向上冒泡由调用方 handleError，不做静默回退（CS03）。
  togglePin: async (id) => {
    const { sessionService } = await import("@/services/sessionService");
    const current = get().chatSessions.find((s) => s.id === id);
    const next = !current?.pinned;
    await sessionService.setPinned(id, next);
    set({
      chatSessions: get().chatSessions.map((s) =>
        s.id === id ? { ...s, pinned: next } : s,
      ),
    });
  },

  isPinned: (id) => get().chatSessions.some((s) => s.id === id && s.pinned),

  // ─── 旧 sessionStore 兼容动作（异步）────────────────

  /**
   * 轻量 upsert：把**后端已创建、但前端列表尚未收录**的会话并入 `chatSessions`。
   *
   * 为什么需要（真机缺陷 2026-10-16「编辑并另存为分支」）：`fork` 出会话后立刻
   * `switchChatSession(新id)`，此刻列表还没被 SSE/刷新补齐 ⇒ G5 守卫判「目标会话已不在列表」
   * 并**丢弃切换**（回落旧会话）⇒ 随后的 `editTruncate` 用旧会话的消息 id 打新会话
   *（Console：`Target message not found`）⇒ 截断落空 ⇒ 分支重载后旧消息回显。
   *
   * 与 `createChatSession`（内部重拉整表 + 排序）相比，本方法只做**单条插入/合并**：
   * fork 这类"后端已建"的路径不必为一条新会话付整表刷新与排队代价，排序交给随后的
   * SSE 刷新（`session:created`）自然收敛。
   */
  upsertChatSession: (session) => {
    const list = get().chatSessions;
    const exists = list.some((s) => s.id === session.id);
    set({
      chatSessions: exists
        ? list.map((s) => (s.id === session.id ? { ...s, ...session } : s))
        : // 新会话置顶：刚 fork 的会话 createdAt/updatedAt 最新，与列表排序方向一致
          [session, ...list],
    });
  },

  loadChatSessions: async () => {
    // P2-4 修复：早退条件从"列表非空"改为"正在加载"——原实现首次加载成功后
    // 所有后续调用都是 no-op，SSE（session:renamed/created/deleted/cleared）
    // 触发的列表刷新永远不生效，侧栏标题/列表必须刷新页面才更新。
    if (get().isLoading) {
      // BUG-6 修复：加载超时兜底——上次加载超过 10s 未完成（网络卡死/重试中）
      // 时强制复位 isLoading 并继续本次刷新，避免 SSE 刷新长期失效
      if (loadStartedAt && Date.now() - loadStartedAt > LOAD_TIMEOUT_MS) {
        logger.warn("loadChatSessions:加载超时，强制复位 isLoading", {
          elapsedMs: Date.now() - loadStartedAt,
        });
        loadStartedAt = 0;
        set({ isLoading: false });
      } else {
        // T-2/A2 修复（2026-08-23）：SSE 刷新不再静默丢弃——排队标记，当前加载完成后
        // 重跑一次（合并多次为一次）。原实现直接 return，session:renamed（标题/列表
        // 变更）在加载窗口内被丢弃，表现为"标题需重开页面才显示"。
        // F10（2026-08-25）：排队节流——500ms 窗口内多次触发只排队一次，
        // 避免高频 SSE 事件造成"加载完成 → 重跑 → 又排队"的持续重载
        const now = Date.now();
        if (
          !_pendingSessionRefresh ||
          now - _lastPendingRefreshAt > REFRESH_THROTTLE_MS
        ) {
          _pendingSessionRefresh = true;
          _lastPendingRefreshAt = now;
          logger.debug("loadChatSessions:加载中，排队本次刷新");
        }
        return;
      }
    }
    set({ isLoading: true, error: null });
    loadStartedAt = Date.now();
    // P1-16：列表加载期间若发生切换/新建/删除，完成时按 switching 语义保留最新 UI 状态
    const listSeqAtStart = _switchSeq;
    try {
      const { sessionService } = await import("@/services/sessionService");
      // P2-4（2026-12-07）：首屏只取一页；SSE/操作触发的刷新按**已加载条数**重取，
      // 避免把用户已经「加载更多」出来的页丢掉。
      const loadedCount = get().chatSessions.length;
      const page = await sessionService.listPage({
        limit: Math.max(SESSION_LIST_PAGE_SIZE, loadedCount),
        offset: 0,
      });
      let sessions = page.items;
      let currentSession = await sessionService.getCurrent();
      // A1 临时对话：listSessions 已排除 temporary 会话，但后端当前会话
      //（getCurrent）可能是临时会话 → 提取出来单独持有，不并入历史列表。
      const tempSession =
        currentSession?.metadata?.temporary === true ? currentSession : null;
      // P2-4：还有后续页时，当前会话不在首页不能据此判定为幽灵。
      const pageHasMore = page.items.length < page.total;

      // N6 修复：切换进行中（switching=true）不覆盖 currentSessionId——
      // SSE 回环（autoGenerateTitle 等广播 session:renamed → 本端 SSE → loadChatSessions）
      // 可穿透 switchChatSession（它只设 switching、不设 isLoading）。若 getCurrent()
      // 响应乱序（返回旧会话 A）会覆盖切换目标 B → 用户点了 B 却停在 A。
      const switching = get().switching || _switchSeq !== listSeqAtStart;
      // L7 修复（会话系统排查 2026-08-13）：后端 current 返回的会话 id 可能不在
      // 列表中（跨端删除场景），直接采用会指向幽灵会话——消息区空白且列表无高亮
      // （switchChatSession 已有 G5 存在性校验，但首次加载/SSE 刷新路径此前无校验）。
      // 不在列表时回退到列表第一个（sessions 已按 updatedAt 降序，第一个最新活跃）。
      // 2026-08-24 修复（刷新循环根因）：后端 current 为 null 时保留现有
      // currentSessionId——原逻辑 resolvedCurrentId = current?.id ?? null，
      // 后端无"当前会话"（getCurrent 返回 null）时每次 loadChatSessions 完成都
      // 把 currentSessionId 清成 null → 组件"无当前会话"→ 触发自动恢复逻辑 →
      // 又 set 回会话 id → 再被下次加载清空 → 无限抖动（页面不断刷新）。
      // 保留前提：现有 currentSessionId 在最新列表中（避免指向幽灵会话）。
      const prevCurrentId = get().currentSessionId;
      let resolvedCurrentId = currentSession?.id ?? prevCurrentId ?? null;
      if (
        !switching &&
        resolvedCurrentId &&
        // #2453：后端 current 已为 null（跨窗口删除）时即使还有后续页也回退到有效会话
        (currentSession === null || !pageHasMore) &&
        !sessions.some((s) => s.id === resolvedCurrentId) &&
        // A1 临时对话：当前为临时会话时不做幽灵回退（临时会话本就不在列表）
        resolvedCurrentId !== (tempSession?.id ?? null)
      ) {
        logger.warn("loadChatSessions:current 返回幽灵会话，回退最近会话", {
          ghostId: resolvedCurrentId,
          sessionCount: sessions.length,
          fallbackId: sessions[0]?.id ?? null,
        });
        resolvedCurrentId = sessions[0]?.id ?? null;
        // BUG-05（2026-10-22 前端巡检）：仅在前端回退不够 —— 后端的「当前会话」
        // 指针仍是那个已不存在的 id，每次加载都会再判一次幽灵、再告警一次。
        // 回退后把结果回写后端（幂等：下次读取即命中列表，不再触发本分支）。
        if (resolvedCurrentId) {
          const fallbackId = resolvedCurrentId;
          sessionService.switch(fallbackId).catch((e) => {
            logger.warn("loadChatSessions:回退后回写当前会话失败", {
              fallbackId,
              error: String(e),
            });
          });
        }
      } else if (!switching && !resolvedCurrentId) {
        // 排查日志：后端无当前会话（current 为 null 或列表为空），
        // 与幽灵回退区分——确认"无当前会话"是正常空列表而非识别失败
        logger.debug("loadChatSessions:无当前会话（current 为空）", {
          sessionCount: sessions.length,
        });
      } else if (!switching && resolvedCurrentId) {
        // 排查日志：校验通过路径（id 在列表中），与幽灵回退对照
        logger.debug("loadChatSessions:current id 校验通过", {
          currentSessionId: resolvedCurrentId,
          sessionCount: sessions.length,
        });
      }
      // 当前会话有效但不在已加载页 ⇒ 并入列表以保持高亮（不计入已加载条数）
      if (
        currentSession &&
        currentSession.metadata?.temporary !== true &&
        resolvedCurrentId === currentSession.id &&
        !sessions.some((s) => s.id === currentSession.id)
      ) {
        sessions = [...sessions, currentSession];
      }
      sessions = sortSessionsForList(sessions);
      // Hub 同步：moduleType/projectId 判定收敛（阶段一 4.2.1）——由
      // metadata.projectId/moduleType + workspaceId（`project-` 前缀兜底）统一换算
      // （镜像后端 4.2.3 双读口径），不再散落硬编码；workspaceId 取后端权威值
      // （chat 会话无 workspaceId，归一为空串）。
      const hubSync = buildHubSyncRecords(sessions, get().sessions);

      // N-63（2026-09-20）：Hub 记录改为**以服务端列表为准**。
      // 原实现是 merge（`{ ...get().sessions, ...hubSync }`）⇒ **只增不减**：
      // 后端已删除的会话、以及本地乐观创建但未落库的会话会永久残留
      // （实测 Hub 1426 条 vs 服务端 864 条，违反"数出同源"）。
      // 宽限：保留**近期本地新建**（60s 内）且服务端尚未返回的会话，
      // 避免"刚点新建 → 列表刷新瞬间消失"。
      const RECENT_LOCAL_GRACE_MS = 60_000;
      const nowMs = Date.now();
      const keepRecentLocal: Record<string, SessionRecord> = {};
      for (const [id, rec] of Object.entries(get().sessions)) {
        if (hubSync[id]) continue;
        // #2721：临时对话不可搜索/不入历史，近日本地宽限不得把它补回持久 sessions
        const recAny = rec as unknown as {
          temporary?: boolean;
          metadata?: { temporary?: boolean };
        };
        if (recAny.metadata?.temporary === true || recAny.temporary === true) {
          continue;
        }
        if (nowMs - rec.createdAt < RECENT_LOCAL_GRACE_MS) {
          keepRecentLocal[id] = rec;
        }
      }
      set({
        chatSessions: sessions,
        currentSessionId: switching
          ? get().currentSessionId
          : resolvedCurrentId,
        // A1 临时对话：当前临时会话单独持有（列表已排除），否则清空
        currentTempSession: tempSession,
        isLoading: false,
        chatSessionsInitialized: true,
        sessions: { ...keepRecentLocal, ...hubSync },
        chatSessionsLoadedCount: page.items.length,
        chatSessionsTotal: Math.max(page.total, page.items.length),
        sessionsHasMore: page.items.length < page.total,
      });
      loadStartedAt = 0; // BUG-6：加载完成复位超时计时
      // T-2/A2 修复：加载期间排队的刷新在此重跑（合并多次为一次）
      if (_pendingSessionRefresh) {
        _pendingSessionRefresh = false;
        logger.debug("loadChatSessions:重跑排队的刷新");
        void get().loadChatSessions();
      }
      logger.info("loadChatSessions:加载完成", {
        sessionCount: sessions.length,
        currentSessionId: currentSession?.id ?? null,
        hubSynced: Object.keys(hubSync).length,
        switching,
      });

      // N6 修复：切换进行中跳过补拉——switchChatSession 会自行 stopAndFlush +
      // getMessages + loadMessages，此处补拉会与其竞态覆盖。
      if (switching) {
        logger.debug("loadChatSessions:切换进行中，跳过补拉消息", {
          switching,
        });
        return;
      }

      // N3 修复：刷新页面后当前会话消息不自动加载 → 消息区空白，必须点侧栏才恢复。
      // loadChatSessions 只设列表 + currentSessionId，不拉消息；chat store 无 persist、
      // _sessionMessageCache 是内存 Map（刷新即失）。set 后若 chat store 中没有
      // 当前会话的消息（空列表或首条 session_id 不匹配），补拉一次（缓存优先）。
      // L7：补拉目标用解析后的 resolvedCurrentId（幽灵校验后的有效 id），
      // 避免用幽灵 id 拉取失败/空。
      const currentId = resolvedCurrentId;
      if (currentId) {
        // F-04：补拉开始时记录切换序号快照——loadConversation 是异步 await，期间
        // 用户可能切换会话（_switchSeq++）。若补拉返回时已完成切换且目标不是本会话语，
        // 必须放弃 loadMessages，否则「消息区显示 A、侧栏高亮 B」的跨会话覆盖。
        const seqSnapshot = _switchSeq;
        // chat store 独立于 rootStore（高频 IO），动态读取避免静态循环依赖
        const { useChatStore } = await import("@/stores/chat");
        const msgs = useChatStore.getState().messages;
        const hasCurrentMsgs =
          msgs.length > 0 && msgs[0].session_id === currentId;
        if (!hasCurrentMsgs) {
          try {
            const { _getCachedMessages } = await import("@/stores/chat");
            const cached = _getCachedMessages(currentId);
            // ⚠ 修复（2026-08-23）：统一走 loadConversation（events 优先 + legacy 合并），
            // 原用 getMessages 直接读 messages.jsonl——历史会话的首条用户消息可能只存在于
            // events.jsonl（写前落盘失败场景），getMessages 返回缺失首条的消息导致前端不显示。
            // loadConversation 的 events 派生含完整首条用户消息，且 events 损坏时自动合并 legacy。
            // N-58：本分支是"刷新页面后自动恢复当前会话"的主入口，原先不传 limit
            // ⇒ 长会话刷新首屏仍全量（实测 192 条 / 742KB）。与切换路径统一取一页。
            const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
              await import("@/stores/chat/chat-message-actions");
            let messages: Message[];
            let hasMore = false;
            let cursor: number | null = null;
            let nextCursor: string | null = null;
            let projectionRevision: string | null = null;
            if (cached) {
              // 缓存仅存完整会话（N-56）⇒ 无更早历史
              messages = cached as Message[];
            } else {
              const page = await sessionService.loadConversation(currentId, {
                limit: MESSAGE_PAGE_LIMIT,
                // #27：首屏按可见条目预算（工具记录不占预算）
                maxVisible: MESSAGE_PAGE_VISIBLE,
              });
              messages = page.messages;
              hasMore = page.hasMore;
              cursor = page.hasMore
                ? (page.messages[0]?.firstEventSeq ??
                  page.messages[0]?.lastEventSeq ??
                  null)
                : null;
              nextCursor = page.nextCursor ?? null;
              projectionRevision = page.projectionRevision ?? null;
            }
            // F-04 守卫：await 返回后仍是本次快照、且当前会话未变时才落消息，
            // 否则放弃（补拉已过期，避免跨会话覆盖）
            if (
              _switchSeq === seqSnapshot &&
              get().currentSessionId === currentId
            ) {
              // 顺序要求（N-56）：hasOlder 必须在 loadMessages 之前写入
              useChatStore.getState().setHasOlder(hasMore);
              useChatStore.getState().setOldestSeq(cursor);
              useChatStore
                .getState()
                .setHistoryPaging(nextCursor, projectionRevision);
              await chatCoordinator.loadMessages(messages, currentId);
              logger.debug("loadChatSessions:补拉当前会话消息", {
                sessionId: currentId,
                fromCache: cached != null,
                messageCount: messages.length,
              });
            } else {
              logger.debug(
                "loadChatSessions:补拉期间发生切换，放弃补拉消息（F-04）",
                {
                  snapshotCurrentId: currentId,
                  currentSessionId: get().currentSessionId,
                },
              );
            }
          } catch (e) {
            // 拉取失败不影响列表展示，保持静默
            logger.debug("loadChatSessions:补拉当前会话消息失败", {
              sessionId: currentId,
              error: String(e),
            });
          }
        } else {
          logger.debug(
            "loadChatSessions:chat store 已有当前会话消息，跳过补拉",
            {
              sessionId: currentId,
              messageCount: msgs.length,
            },
          );
        }
      }
    } catch (error) {
      const { handleClientError } = await import("@/utils/handleError");
      handleClientError(
        error,
        { module: "stores:sessionSlice", action: "loadChatSessions" },
        "warn",
      );
      set({ error: String(error), isLoading: false });
      loadStartedAt = 0; // BUG-6：加载失败复位超时计时
    }
  },

  /**
   * P2-4（2026-12-07）：加载下一页会话并合并。
   * 失败只记录并保留现有列表（不把分页失败当成"列表清空"）。
   */
  loadMoreChatSessions: async () => {
    if (get().loadingMoreSessions || !get().sessionsHasMore) return;
    set({ loadingMoreSessions: true });
    try {
      const { sessionService } = await import("@/services/sessionService");
      const offset = get().chatSessionsLoadedCount;
      const page = await sessionService.listPage({
        limit: SESSION_LIST_PAGE_SIZE,
        offset,
      });
      const existing = get().chatSessions;
      const seen = new Set(existing.map((s) => s.id));
      const appended = page.items.filter((s) => !seen.has(s.id));
      const merged = sortSessionsForList([...existing, ...appended]);
      const hubSync = buildHubSyncRecords(appended, get().sessions);
      const loadedCount = offset + page.items.length;
      set({
        chatSessions: merged,
        sessions: { ...get().sessions, ...hubSync },
        chatSessionsLoadedCount: loadedCount,
        chatSessionsTotal: Math.max(page.total, loadedCount),
        // 空页防御：后端返回 0 条但 total 更大时不无限提供「加载更多」
        sessionsHasMore: page.items.length > 0 && loadedCount < page.total,
        loadingMoreSessions: false,
      });
    } catch (e) {
      const { handleClientError } = await import("@/utils/handleError");
      handleClientError(
        e,
        { module: "stores:sessionSlice", action: "loadMoreChatSessions" },
        "warn",
      );
      set({ loadingMoreSessions: false });
    }
  },

  /** P2-4：搜索需要全量时循环加载剩余页（最多 20 页，且无进展即停止） */
  loadAllChatSessions: async () => {
    let guard = 0;
    while (get().sessionsHasMore && guard < 20) {
      guard += 1;
      const before = get().chatSessionsLoadedCount;
      await get().loadMoreChatSessions();
      if (get().chatSessionsLoadedCount === before) break;
    }
  },

  createChatSession: (
    title: string,
    opts?: { temporary?: boolean; workMode?: "plan" | "do" },
  ) => {
    // G2 竞态修复：复用进行中的创建——快速双击"新建"时第二次调用返回同一 Promise，
    // 不并发创建两个会话（原实现无防护，接口 Promise<Session> 保持不变）。
    if (_pendingCreate) {
      logger.debug("createChatSession:创建进行中，复用同一 Promise", { title });
      return _pendingCreate;
    }
    logger.debug("创建会话:", title);
    const promise = (async () => {
      // 时序日志基准：t0 = 本次创建起点；seq = 进入时的切换序号（G1 递增后），
      // 用于区分并发实例的执行顺序
      const t0 = performance.now();
      // G1 竞态修复：递增切换序号使进行中的 switchChatSession 过期——否则切换 B
      // 进行中点击"新建"（C 已 set currentSessionId=C）后，switch B 完成仍会
      // set currentSessionId=B 覆盖新会话；同时清掉旧切换的 switching（过期 switch
      // 的 finally 不再重置，需在此兜底）。
      const seq = ++_switchSeq;
      set({ switching: false, isLoading: true, error: null });
      logger.info("createChatSession:①开始", {
        seq,
        title,
        t: (performance.now() - t0).toFixed(0),
      });
      try {
        const { sessionService } = await import("@/services/sessionService");

        // 获取当前后端生效模型
        let modelId: string | undefined;
        try {
          const { modelSwitchService } =
            await import("@/services/modelSwitchService");
          const current = await modelSwitchService.getCurrent();
          // 会话 modelId 统一存 UUID（model_registry.id），与切换/恢复接口对齐；
          // 老后端无 modelUuid 时回退模型名
          modelId = current.modelUuid || current.modelId;
          logger.info("createChatSession:②模型已获取", {
            seq,
            modelId,
            t: (performance.now() - t0).toFixed(0),
          });
        } catch (e) {
          logger.warn("createChatSession:②获取模型失败", {
            seq,
            error: String(e),
            t: (performance.now() - t0).toFixed(0),
          });
          const { handleClientError } = await import("@/utils/handleError");
          handleClientError(
            e,
            {
              module: "stores:sessionSlice",
              action: "createChatSession:getModelId",
            },
            "warn",
          );
        }

        // 获取任务分工配置
        let tasksOverride: Record<string, string> | undefined;
        try {
          const { modelSwitchService } =
            await import("@/services/modelSwitchService");
          const tasks = await modelSwitchService.getTasks();
          tasksOverride = tasks as Record<string, string>;
        } catch (e) {
          const { handleClientError } = await import("@/utils/handleError");
          handleClientError(
            e,
            {
              module: "stores:sessionSlice",
              action: "createChatSession:getTasks",
            },
            "warn",
          );
        }

        // 获取当前工作空间 — 从 moduleContext 读取，不再依赖 currentWorkspaceId
        const ctx = get().moduleContext;
        const workspaceId =
          ctx.moduleType === "project" ? ctx.projectId : undefined;
        // P2-2: workspacePath 应为真实 sandboxPath（worktree.path），而非项目名
        const workspacePath =
          ctx.moduleType === "project" && ctx.projectId
            ? get().worktrees[ctx.projectId]?.path
            : undefined;

        const session = await sessionService.create(title, {
          modelId,
          workspaceId,
          workspacePath,
          moduleType: ctx.moduleType,
          // 2026-12-05：projectId 只在**项目上下文**写入 —— 此前无条件透传，
          // 若 moduleContext 残留旧 projectId（离开项目页后的短暂窗口），
          // 在对话模块新建的会话会被错误归到项目里。
          projectId: ctx.moduleType === "project" ? ctx.projectId : undefined,
          // Phase 0.E：创建时直接落 workMode（替代旧 workspace 创建接口的 mode）
          workMode: opts?.workMode,
          // A1 临时对话：透传 temporary，后端标记 metadata.temporary
          temporary: opts?.temporary,
        });
        const sessionWithTasks: Session = tasksOverride
          ? {
              ...session,
              tasksOverride: tasksOverride as unknown as Partial<
                import("@/types/model").TaskModelConfig
              >,
            }
          : session;

        // F6（SESS-26，2026-12-20）：创建请求在途期间若发生了更新的切换/新建（seq 过期），
        // 不得再用本次结果清空消息区或覆盖 currentSessionId / 列表快照。
        if (seq !== _switchSeq) {
          logger.info(
            "createChatSession:过期创建被丢弃（期间发生了更新的切换）",
            {
              seq,
              latestSeq: _switchSeq,
              sessionId: session.id,
            },
          );
          set({ isLoading: false });
          return sessionWithTasks;
        }
        logger.info("createChatSession:③后端会话已创建", {
          seq,
          sessionId: session.id,
          t: (performance.now() - t0).toFixed(0),
        });
        logger.debug("会话已创建: " + session.id, { modelId, workspaceId });

        // Phase 0（#2826）：新建会话只解除旧会话的本地订阅并落盘待保存 blocks，
        // 与 switchChatSession 一致；不得调用 stopAndFlush/stopMessage 中止旧会话，
        // 旧会话由后端继续后台执行，切回时自动 attach 追平。
        try {
          await chatCoordinator.detachAndFlush();
          // P1-16：await 期间若发生新切换/新建，后续不得清空/覆盖新会话
          if (seq !== _switchSeq) return sessionWithTasks;
          logger.info("createChatSession:④旧流已解除订阅并落盘", {
            seq,
            newSessionId: session.id,
            t: (performance.now() - t0).toFixed(0),
          });
        } catch (e) {
          logger.warn("createChatSession:④detachAndFlush 失败", {
            seq,
            newSessionId: session.id,
            error: String(e),
            t: (performance.now() - t0).toFixed(0),
          });
          const { handleClientError } = await import("@/utils/handleError");
          handleClientError(
            e,
            {
              module: "stores:sessionSlice",
              action: "createChatSession:detachAndFlush",
            },
            "warn",
          );
        }

        // 清空 chatStore 消息
        try {
          await chatCoordinator.clearMessages();
          if (seq !== _switchSeq) return sessionWithTasks;
        } catch (e) {
          const { handleClientError } = await import("@/utils/handleError");
          handleClientError(
            e,
            {
              module: "stores:sessionSlice",
              action: "createChatSession:clearMessages",
            },
            "warn",
          );
        }

        // 重新加载会话列表（F-01：列表加载失败不阻断已成功的会话创建——
        // list() 现已对真失败上抛，此处捕获后保留现有列表仅更新当前会话）
        let sessions: Session[];
        try {
          sessions = sortSessionsForList(await sessionService.list());
        } catch (e) {
          logger.warn("createChatSession:重新加载会话列表失败，沿用现有列表", {
            seq,
            error: String(e),
          });
          sessions = get().chatSessions;
        }
        // P1-16：列表 await 期间发生新切换/新建 ⇒ 丢弃本次 UI 提交
        if (seq !== _switchSeq) return sessionWithTasks;

        set({
          chatSessions: sessions,
          currentSessionId: sessionWithTasks.id,
          // A1 临时对话：临时会话单独持有（后端 listSessions 已排除，不入历史列表）
          currentTempSession: opts?.temporary ? sessionWithTasks : null,
          isLoading: false,
        });
        logger.info("createChatSession:⑤状态已更新", {
          seq,
          sessionId: sessionWithTasks.id,
          t: (performance.now() - t0).toFixed(0),
        });

        // 同步到 SessionHub：注入 moduleType + projectId（从 moduleContext 读取）
        // #2722：临时对话只存 currentTempSession，不写入 root sessions/历史列表
        if (!opts?.temporary) {
          get().createSession(
            ctx.moduleType,
            title,
            sessionWithTasks.id,
            sessionWithTasks.workspaceId ?? "",
          );
        }

        logger.info("createChatSession:✅完成", {
          seq,
          sessionId: sessionWithTasks.id,
          totalMs: (performance.now() - t0).toFixed(0),
        });
        return sessionWithTasks;
      } catch (error) {
        logger.warn("createChatSession:❌失败", {
          seq,
          error: String(error),
          t: (performance.now() - t0).toFixed(0),
        });
        const { handleClientError } = await import("@/utils/handleError");
        handleClientError(
          error,
          { module: "stores:sessionSlice", action: "createChatSession" },
          "warn",
        );
        // W1 修复：handleClientError 仅记日志不弹 toast——后端不可用时
        // 用户必须能看到"创建失败"而不是误以为成功，故追加 toast
        const { toastError } = await import("@/stores/toastStore");
        toastError(error);
        set({ error: String(error), isLoading: false });
        throw error;
      }
    })(); // 结束 async IIFE
    // G2：注册进行中的创建，完成后清理（用引用比较防并发覆盖）
    _pendingCreate = promise;
    // F-05：finally 返回的是派生 Promise，无人持有/处理——原 `promise.finally(...)`
    // 产生的派生 Promise 在 promise reject 时会再次 reject，因无人 catch 触发额外
    // UnhandledPromiseRejection。加 fs.noop catch 吞掉派生链的 rejection（业务错误
    // 已由原始 promise 的调用方 catch 处理，此处只负责清理 _pendingCreate）。
    void promise
      .finally(() => {
        if (_pendingCreate === promise) _pendingCreate = null;
      })
      .catch(() => {});
    return promise;
  },

  switchChatSession: async (id: string) => {
    const t0 = performance.now();
    // P1-2：记录本次切换序号，供后续"仍是最新一次切换"校验
    const seq = ++_switchSeq;
    // G1：记录进行中的切换目标（deleteChatSession 据此精确过期）
    _activeSwitchTarget = id;
    const prevId = get().currentSessionId;
    // Issue #1714：记录切换开始时目标是否在当前已加载分页中，用于区分“期间被删除”
    // 与“目标本就不在已加载分页（持久化标签/深链/未加载页）”。
    const existedInListAtStart = get().chatSessions.some((s) => s.id === id);
    // 时序日志（非 DEV 也输出，便于运行时观察并发顺序；seq 区分并发实例）
    logger.info("switchChatSession:①开始", {
      seq,
      sessionId: id,
      prevId: prevId ?? null,
      t: 0,
    });
    if (import.meta.env.DEV)
      logger.debug("[Diag:switch] ═══ 开始切换会话", {
        sessionId: id,
        prevId,
        t0,
      });
    set({ switching: true, error: null });

    try {
      // #2684：切换会话只解除本地订阅（不视为用户停止）+ flush 未持久化 blocks；
      // 后端经断连宽限继续，切回时自动 attach 追平。显式「停止」按钮才中止后端。
      const t1 = performance.now();
      const msgs = await chatCoordinator.detachAndFlush();
      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ① stopMessage + flushPendingSaves", {
          ms: (performance.now() - t1).toFixed(1),
        });

      // 记录离开当前会话（用于回切摘要）
      if (prevId) {
        const lastMsgId = msgs.length > 0 ? msgs[msgs.length - 1].id : null;
        import("@/components/ChatArea/ReEntryBanner")
          .then((m) => m.recordSessionLeave(prevId, lastMsgId))
          .catch(() => {
            /* ReEntryBanner 动态加载失败，静默忽略 */
          });
      }

      // #2839：全局副作用（后端 current / 模型 / 工作区）前先做切换序号校验
      if (seq !== _switchSeq) {
        logger.info("switchChatSession:过期切换在副作用前丢弃", {
          sessionId: id,
          seq,
          latestSeq: _switchSeq,
        });
        return;
      }

      const t2 = performance.now();
      const { sessionService } = await import("@/services/sessionService");
      const session = await sessionService.switch(id);
      // #2839：后端 switch 是全局副作用；若在途时已被更新的切换取代，
      // 补偿切回最新目标，避免刷新/重启后落到过期会话。
      if (seq !== _switchSeq) {
        const latestTarget = _activeSwitchTarget ?? get().currentSessionId;
        logger.info("switchChatSession:过期切换在后端 switch 后丢弃并补偿", {
          sessionId: id,
          seq,
          latestSeq: _switchSeq,
          latestTarget,
        });
        if (latestTarget && latestTarget !== id) {
          void sessionService.switch(latestTarget).catch(() => {});
        }
        return;
      }
      logger.info("switchChatSession:②后端切换完成", {
        seq,
        sessionId: id,
        title: session?.title ?? null,
        hasWorkspace: !!session?.workspaceId,
        t: (performance.now() - t0).toFixed(0),
      });
      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ② POST /v1/sessions/:id/switch", {
          ms: (performance.now() - t2).toFixed(1),
          title: session?.title,
          hasWorkspace: !!session?.workspaceId,
        });

      // 获取消息（优先缓存 → A1：未命中时走 loadConversation 增量 events 派生）
      const t3 = performance.now();
      const { _getCachedMessages } = await import("@/stores/chat");
      const cached = _getCachedMessages(id);
      const fromCache = cached != null;
      let messages: Message[];
      // F1（SESS-21，2026-12-20）：分页游标先记在局部变量，与 currentSessionId / 消息区
      // 在最终提交点一起写入 —— 原实现在这里就写 store，当前会话仍是 A ⇒ 污染 A 的分页态。
      let loadedHasOlder = false;
      let loadedOldestSeq: number | null = null;
      let loadedNextCursor: string | null = null;
      let loadedProjectionRevision: string | null = null;
      if (fromCache) {
        messages = cached as Message[];
        // N-56：缓存仅存完整会话（分页结果不写缓存），命中即代表没有更早历史
      } else {
        // A1：走 loadConversation（events 增量 → 纯函数派生），与流式渲染路径一致
        // KB-LONG-SESSION 分页：与启动恢复路径（restoreMessagesToCurrentSession）
        // 统一传 limit，长会话主链路只取最近一页，避免数百 KB 首屏响应体（N-55）。
        const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
          await import("@/stores/chat/chat-message-actions");
        const loaded = await sessionService.loadConversation(id, {
          limit: MESSAGE_PAGE_LIMIT,
          // #27：首屏按可见条目预算（工具记录不占预算）
          maxVisible: MESSAGE_PAGE_VISIBLE,
        });
        messages = loaded.messages;
        // 游标存**后端分页边界**（loaded.messages[0].lastEventSeq），不能用 store
        // 拼接后的首条 —— 见 chat-message.types.ts 的 oldestSeq 说明。
        loadedHasOlder = loaded.hasMore;
        loadedOldestSeq = loaded.hasMore
          ? (loaded.messages[0]?.firstEventSeq ??
            loaded.messages[0]?.lastEventSeq ??
            null)
          : null;
        loadedNextCursor = loaded.nextCursor ?? null;
        loadedProjectionRevision = loaded.projectionRevision ?? null;
      }
      // #2839：消息加载在途期间可能已被新切换取代 —— 未写 store 前直接返回
      if (seq !== _switchSeq) {
        logger.info("switchChatSession:过期切换在消息加载后丢弃", {
          sessionId: id,
          seq,
          latestSeq: _switchSeq,
        });
        return;
      }
      logger.info("switchChatSession:③消息已加载", {
        seq,
        sessionId: id,
        count: messages.length,
        fromCache,
        source: fromCache ? "memory-cache" : "events-incremental",
        t: (performance.now() - t0).toFixed(0),
      });
      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ③ getMessages", {
          ms: (performance.now() - t3).toFixed(1),
          count: messages.length,
          fromCache,
        });

      // 清除路径缓存
      import("@/components/ChatArea/markdown/pathCache")
        .then((m) => m.clearPathCache())
        .catch(() => {
          /* pathCache 动态加载失败，静默忽略 */
        });

      // 更新当前会话 ID + 同步 SessionHub（最后执行，触发 React 渲染）
      // P1-2：写入前校验本次仍是最新一次切换——若期间用户又点了其他会话，
      // 本次的 getMessages/loadMessages 等副作用已被后续切换打断，直接丢弃，
      // 避免慢请求后完成覆盖最新目标（乱序覆盖竞态）。
      if (seq !== _switchSeq) {
        logger.info("switchChatSession:过期切换被丢弃（乱序竞态防护）", {
          sessionId: id,
          seq,
          latestSeq: _switchSeq,
        });
        if (import.meta.env.DEV)
          logger.debug("[Diag:switch] ⏭ 过期切换被丢弃", {
            sessionId: id,
            seq,
            latestSeq: _switchSeq,
          });
        // E1 修复：丢弃前把消息区恢复为当前有效会话（本切换的 loadMessages(B)
        // 已写入 store 但 currentSessionId 未变 → 消息区与侧栏不一致窗口）
        await restoreMessagesToCurrentSession(get);
        return;
      }
      // G5 竞态修复：目标会话已不在列表（await 期间被删除/清空）→ 丢弃本次切换。
      // 侧栏渲染基于 chatSessions，目标必然曾存在；此刻不在 = 列表已刷新（SSE
      // session:deleted/cleared 触发）且目标已删，set currentSessionId 会残留幽灵。
      // 列表状态已由 loadChatSessions 纠正，直接丢弃即可。
      if (!get().chatSessions.some((s) => s.id === id)) {
        if (!existedInListAtStart) {
          // Issue #1714：目标不在当前已加载分页（持久化标签/深链/未加载页），
          // 后端 switch 已成功且返回会话 ⇒ upsert 收录后继续切换。
          if (session) {
            get().upsertChatSession(session);
            logger.info(
              "switchChatSession:目标不在已加载分页，已 upsert 后继续切换",
              {
                sessionId: id,
                seq,
              },
            );
          } else {
            logger.info("switchChatSession:目标会话无法从后端取得，丢弃切换", {
              sessionId: id,
              seq,
            });
            await restoreMessagesToCurrentSession(get);
            return;
          }
        } else {
          logger.info("switchChatSession:目标会话已不在列表，丢弃切换", {
            sessionId: id,
            seq,
          });
          // E1 修复：同上，丢弃前恢复消息区一致性
          await restoreMessagesToCurrentSession(get);
          return;
        }
      }
      const t5 = performance.now();
      // F1（SESS-21）：分页游标 + currentSessionId + 消息区连续提交 —— 先写好游标与
      // currentSessionId，随即 loadMessages(B)，消除「消息区已是 B、侧栏/输入仍是 A」窗口
      // （原实现先 loadMessages(B)，再经模型恢复/工作区等多个 await 后才 set currentSessionId）。
      const { useChatStore } = await import("@/stores/chat");
      useChatStore.getState().setHasOlder(loadedHasOlder);
      useChatStore.getState().setOldestSeq(loadedOldestSeq);
      useChatStore
        .getState()
        .setHistoryPaging(loadedNextCursor, loadedProjectionRevision);
      // P1-20：切换会话清空仅属于上一会话的临时 UI 状态（回复/编辑/恢复/回滚）
      useChatStore.setState?.({
        error: null,
        errorCode: null,
        pendingReplyToId: null,
        replyMessage: null,
        editTarget: null,
        recoverySessionId: null,
        rollbackSnapshot: null,
      } as never);
      // P3-1：切换成功推进前端执行代次，旧会话异步回调提交即失效
      bumpClientSessionEpoch(id);
      set({ currentSessionId: id, currentTempSession: null });
      const t4 = performance.now();
      await chatCoordinator.loadMessages(messages, id);
      // #2684：切回仍在后台运行的会话 ⇒ 自动接入正在运行的 run 追平（无需手动点「接入」）
      void (async () => {
        try {
          const { getSessionRuntimeStatus } = await import(
            "@/services/sessionRuntimeService"
          );
          const status = await getSessionRuntimeStatus(id);
          if (seq !== _switchSeq) return;
          if (status.streaming && status.attachable) {
            const { useChatStore } = await import("@/stores/chat");
            await useChatStore.getState().attachSessionStream(id);
          }
        } catch (err) {
          logger.warn("switchChatSession:自动接入后台流检查失败", {
            sessionId: id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      logger.info("switchChatSession:④setMessages 完成", {
        seq,
        sessionId: id,
        t: (performance.now() - t0).toFixed(0),
      });
      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ④ setMessages 完成", {
          ms: (performance.now() - t4).toFixed(1),
        });
      logger.info("switchChatSession:⑤状态已更新", {
        seq,
        sessionId: id,
        t: (performance.now() - t0).toFixed(0),
      });
      // 同步 SessionHub：以「后端 workspaceId」为权威标记会话归属，而非当前
      // currentWorkspaceId —— 防止在项目 worktree 上下文中切换普通会话时
      // 被误标为用户项目会话（导致 /chat 页侧栏过滤隐藏）。
      const existingHub = get().sessions[id];
      // R-C 修复：合并更新而非 createSession 重建——createSession 全新构造
      // 默认 context，切一次会话 projectId/context.modelId/context.agentId 等
      // 原有字段就被覆盖丢失（loadChatSessions 从 metadata 同步的 Hub 数据被冲掉）。
      // 合并仅更新后端权威字段（moduleType/projectId/title/workspaceId），保留已有 context。
      // 阶段一 4.2.1：moduleType/projectId 经统一换算（metadata.projectId + workspaceId
      // `project-` 前缀兜底），切换项目会话（Hub 缺失/滞后）不再被误标为 chat。
      const switchMd = (session?.metadata ?? {}) as Record<string, unknown>;
      const switchWs = session?.workspaceId ?? "";
      const moduleType = resolveSessionModuleType(
        switchMd,
        existingHub,
        switchWs,
      );
      set((state) => {
        const prev = state.sessions[id];
        return {
          sessions: {
            ...state.sessions,
            [id]: {
              ...(prev ?? { id }),
              id,
              moduleType,
              projectId: resolveSessionProjectId(
                switchMd,
                existingHub,
                switchWs,
              ),
              title:
                session.title ??
                prev?.title ??
                `新${getNameByModuleType(moduleType)}`,
              workspaceId:
                session.workspaceId ??
                existingHub?.workspaceId ??
                prev?.workspaceId ??
                "",
              updatedAt: Date.now(),
            },
          },
        };
      });
      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ⑤ store 更新 + SessionHub 同步", {
          ms: (performance.now() - t5).toFixed(1),
        });

      // #2839：模型/工作区联动均为全局副作用 —— 仅在提交当前会话且仍是最新切换时执行；
      // 每个 await 后再次校验，避免过期切换覆盖新切换的全局状态。
      if (session.modelId && seq === _switchSeq) {
        try {
          const t6 = performance.now();
          const { modelSwitchService } =
            await import("@/services/modelSwitchService");
          const current = await modelSwitchService.getCurrent();
          if (seq !== _switchSeq) {
            logger.info("switchChatSession:过期切换在模型恢复前丢弃", {
              sessionId: id,
              seq,
              latestSeq: _switchSeq,
            });
            return;
          }
          // 用 UUID 比较（current.modelUuid 是 UUID，session.modelId 是 UUID）
          // P3-8 修复：老后端无 modelUuid 时回退比较 modelId（模型名），
          // 避免 current.modelUuid 为 undefined 时静默跳过模型恢复
          const currentModelId = current.modelUuid ?? current.modelId;
          if (currentModelId && currentModelId !== session.modelId) {
            await modelSwitchService.switch(session.modelId);
          }
          if (import.meta.env.DEV)
            logger.debug("[Diag:switch] ⑥ 模型恢复", {
              ms: (performance.now() - t6).toFixed(1),
              modelId: session.modelId,
            });
        } catch (e) {
          if (import.meta.env.DEV)
            logger.warn("[Diag:switch] ⑥ 模型恢复失败", e);
          const { handleClientError } = await import("@/utils/handleError");
          handleClientError(
            e,
            {
              module: "stores:sessionSlice",
              action: "switchChatSession:modelRestore",
            },
            "warn",
          );
        }
      } else if (import.meta.env.DEV) {
        logger.debug("[Diag:switch] ⑥ 模型恢复跳过（无 modelId 或已过期）");
      }

      if (seq !== _switchSeq) {
        logger.info("switchChatSession:过期切换在工作区联动前丢弃", {
          sessionId: id,
          seq,
          latestSeq: _switchSeq,
        });
        return;
      }

      // 刷新路由状态（异步 fire-and-forget、不阻塞会话切换）
      const t7 = performance.now();
      useModelSwitchStore
        .getState()
        .loadCurrent()
        .catch(() => {
          /* 静默失败：路由刷新不影响会话切换 */
        });
      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ⑦ 路由刷新", {
          ms: (performance.now() - t7).toFixed(1),
        });

      // 联动工作空间
      // P2（2026-10-29）：`workspaceId` 可能是**项目 id**（`proj_*`）或系统工作空间 id，
      // 它们在后端没有 workspace 记录 ⇒ `GET /v1/workspaces/proj_…` 必然 404
      //（真机打开旧会话时 console 出现 `Workspace not found`）。项目归属由
      // `metadata.projectId` + 项目页承载，不需要这层联动，直接跳过。
      if (
        session.workspaceId &&
        !isProjectEntityId(session.workspaceId) &&
        seq === _switchSeq
      ) {
        try {
          const { useWorkspaceStore } = await import("@/stores/workspaceStore");
          if (seq !== _switchSeq) return;
          const wsState = useWorkspaceStore.getState();
          if (wsState.currentWorkspace?.id !== session.workspaceId) {
            wsState
              .openWorkspace(session.workspaceId)
              .catch(async (err: unknown) => {
                const { handleClientError } =
                  await import("@/utils/handleError");
                handleClientError(
                  err,
                  {
                    module: "stores:sessionSlice",
                    action: "switchChatSession:workspaceLink",
                  },
                  "warn",
                );
              });
          }
        } catch (e) {
          const { handleClientError } = await import("@/utils/handleError");
          handleClientError(
            e,
            {
              module: "stores:sessionSlice",
              action: "switchChatSession:workspaceLoad",
            },
            "warn",
          );
        }
      }

      if (import.meta.env.DEV)
        logger.debug("[Diag:switch] ✅ 切换完成（数据就绪）", {
          sessionId: id,
          totalMs: (performance.now() - t0).toFixed(1),
        });
      logger.info("switchChatSession:✅完成", {
        seq,
        sessionId: id,
        totalMs: (performance.now() - t0).toFixed(0),
      });
    } catch (error) {
      logger.warn("switchChatSession:❌失败", {
        seq,
        sessionId: id,
        error: String(error),
        t: (performance.now() - t0).toFixed(0),
      });
      if (import.meta.env.DEV)
        logger.error("[Diag:switch] ❌ 切换失败", {
          sessionId: id,
          error: String(error),
          totalMs: (performance.now() - t0).toFixed(1),
        });

      // N1 修复：目标会话不存在（sessionService.switch 对 404 抛出）——
      // 原实现静默降级内存假会话导致"空壳会话复活"。此处清理残留（chatSessions
      // + SessionHub + pinned + 消息缓存）并切到最近会话，避免幽灵项残留。
      const isNotFound =
        error instanceof Error &&
        (error as unknown as { statusCode?: number }).statusCode === 404;
      if (isNotFound && seq === _switchSeq) {
        const remaining = get().chatSessions.filter((s) => s.id !== id);
        const next = remaining[0] ?? null;
        logger.info("switchChatSession:目标会话不存在(404)，清理残留并切换", {
          sessionId: id,
          remainingCount: remaining.length,
          nextSessionId: next?.id ?? null,
          seq,
        });
        set({
          chatSessions: remaining,
          currentSessionId: next?.id ?? null,
        });
        const { [id]: _removed, ...restSessions } = get().sessions;
        set({ sessions: restSessions });
        try {
          const { staleSessionCache } =
            await import("@/stores/chat/chat-history.slice");
          staleSessionCache(id);
          // 2026-12-28 Issue #1713：404 降级同步清理持久化标签，避免失效标签残留
          const { useSessionTabsStore } =
            await import("@/stores/sessionTabsStore");
          const tabsState = useSessionTabsStore.getState();
          const nextTabs = tabsState.tabs.filter((tab) => tab.sessionId !== id);
          if (nextTabs.length !== tabsState.tabs.length) {
            tabsState.setTabs(nextTabs);
          }
        } catch (err) {
          logger.warn("switchChatSession:404 清理缓存/标签失败", {
            sessionId: id,
            error: String(err),
          });
        }
        if (next) {
          try {
            const { sessionService } =
              await import("@/services/sessionService");
            // N4 修复：同步后端 currentId——原实现只 getMessages + loadMessages，
            // 后端 404 时 currentId 仍保持旧值，刷新后 getCurrentSession 返回旧值
            // 导致 currentSessionId 漂移。
            await sessionService.switch(next.id).catch(() => {});
            // ⚠ 统一走 loadConversation（events 优先 + legacy 合并），确保首条用户消息等
            // 仅存在于 events.jsonl 的消息被加载（getMessages 只读 messages.jsonl，可能缺失）。
            // #2916：与主切换路径同口径，只加载最近一页
            const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
              await import("@/stores/chat/chat-message-actions");
            const loaded = await sessionService.loadConversation(next.id, {
              limit: MESSAGE_PAGE_LIMIT,
              maxVisible: MESSAGE_PAGE_VISIBLE,
            });
            await applyLoadedConversation(next.id, loaded);
            logger.debug("switchChatSession:404 清理后已切到最近会话", {
              sessionId: id,
              nextSessionId: next.id,
              messageCount: loaded.messages.length,
            });
          } catch (e) {
            logger.warn("switchChatSession:404 清理后加载最近会话失败", {
              sessionId: id,
              nextSessionId: next.id,
              error: String(e),
            });
            await clearConversationState();
          }
        } else {
          await clearConversationState();
        }
        set({ error: null });
        return;
      }

      const { handleClientError } = await import("@/utils/handleError");
      handleClientError(
        error,
        { module: "stores:sessionSlice", action: "switchChatSession" },
        "warn",
      );
      // P13: 仅当当前会话仍是切换目标时才回退（防止并发切换覆盖）
      // P1-2: 仅最新一次切换处理错误——过期切换的失败不覆盖新切换的错误状态
      if (seq === _switchSeq) {
        if (prevId && get().currentSessionId === id) {
          set({ currentSessionId: prevId });
        }
        set({ error: String(error) });
      }
    } finally {
      // G1：清除进行中的切换目标标记
      if (_activeSwitchTarget === id) {
        _activeSwitchTarget = null;
      }
      // P1-2: 仅最新切换负责重置 switching，防止过期切换提前清掉新切换的 loading 指示
      if (seq === _switchSeq) {
        set({ switching: false });
      }
    }
  },

  deleteChatSession: async (id: string) => {
    // G1 竞态修复：仅当删除的是**进行中切换的目标**时才使该 switch 过期——
    // 切换 B 进行中删除 B，switch B 完成后再 set currentSessionId=B 会残留幽灵；
    // 删除其他会话不影响进行中的切换（不过度丢弃用户刚点的切换）。
    if (_activeSwitchTarget === id) {
      _switchSeq++;
      set({ switching: false });
      logger.info("deleteChatSession:删除进行中切换的目标，使该切换过期", {
        sessionId: id,
      });
    }
    // F5（SESS-25，2026-12-20）：仅删除**当前会话**时才停止当前 UI 的在途流；
    // 删除其它会话不得掐断当前会话正在生成的回复。
    if (get().currentSessionId === id) {
      try {
        await chatCoordinator.stopMessage();
      } catch {
        // @ignore-catch — 删除会话时停止当前流失败忽略，继续删除
      }
    }
    // 阶段2：删除会话时放弃其挂起流（中止控制器 + 解除挂起等待 + 清理暂停状态，
    // 防止等待者 / ghostCheck 定时器 / 控制器永久泄漏）。幂等：未挂起则无操作。
    await chatCoordinator.abortPausedStream(id).catch(() => {});
    const deleteSeq = _switchSeq;
    // P1-16：删除 await 期间若发生新切换/新建，只移除被删条目，不覆盖新会话 UI
    const bailIfStale = (): boolean => {
      if (_switchSeq === deleteSeq) return false;
      set({
        chatSessions: get().chatSessions.filter((s) => s.id !== id),
        isLoading: false,
      });
      get().deleteSession(id);
      void import("@/stores/chat/sessionRuntimeStore").then(({ useSessionRuntimeStore }) =>
        useSessionRuntimeStore.getState().clearRuntime(id),
      );
      return true;
    };

    set({ isLoading: true, error: null });
    try {
      const { sessionService } = await import("@/services/sessionService");
      try {
        await sessionService.delete(id);
      } catch (deleteErr) {
        // #2880：按结构化 statusCode/code 判断 409 session_streaming（不再匹配中文文案），
        // 停止确认与流收尾竞态时短暂等待后重试一次；其它错误原样抛出
        const errInfo = deleteErr as {
          statusCode?: number;
          code?: unknown;
        };
        if (errInfo.statusCode === 409 && errInfo.code === "session_streaming") {
          await new Promise((resolve) => setTimeout(resolve, 300));
          await sessionService.delete(id);
        } else {
          throw deleteErr;
        }
      }
      logger.info("deleteChatSession:删除成功", { sessionId: id });
      // P3-1：删除会话推进代次，旧会话迟到异步回调不得再提交
      bumpClientSessionEpoch(id);
      // 删除会话时同步清理其排队消息，避免用户切走/删除后旧队列残留或误发
      await chatCoordinator.clearSessionQueue(id).catch(() => {});

      // R-K 修复：删除会话后清除其消息缓存，防止残留（切回时拉到幽灵数据）
      const { staleSessionCache } =
        await import("@/stores/chat/chat-history.slice");
      staleSessionCache(id);
      // #2847：删除会话后回收运行时桶，避免 runtimes 无界增长/状态继承
      const { useSessionRuntimeStore } =
        await import("@/stores/chat/sessionRuntimeStore");
      useSessionRuntimeStore.getState().clearRuntime(id);
      // #2848：删除成功同步清理前端 session/control 控制态条目
      const { useSessionControlStore } =
        await import("@/stores/sessionControlStore");
      useSessionControlStore.getState().removeSession(id);

      if (bailIfStale()) return;
      const sessions = get().chatSessions.filter((s) => s.id !== id);

      if (get().currentSessionId === id) {
        if (sessions[0]) {
          const nextTarget = sessions[0];
          logger.info("deleteChatSession:当前会话被删，切到最近会话", {
            deletedSessionId: id,
            nextSessionId: nextTarget.id,
          });
          // P3-3 修复：同步通知后端切换当前会话——原实现仅更新前端
          // currentSessionId，后端 currentId 仍指向已删除的会话（置 null），
          // 重启后当前会话丢失。fire-and-forget，不阻塞删除流程。
          sessionService.switch(nextTarget.id).catch(async (e) => {
            const { handleClientError } = await import("@/utils/handleError");
            handleClientError(
              e,
              {
                module: "stores:sessionSlice",
                action: "deleteChatSession:switchNext",
              },
              "warn",
            );
          });
          let activeId: string | null = nextTarget.id;
          try {
            // #2916：统一分页加载最近一页，避免删除当前会话后全量拉取长会话
            const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
              await import("@/stores/chat/chat-message-actions");
            const loaded = await sessionService.loadConversation(
              nextTarget.id,
              {
                limit: MESSAGE_PAGE_LIMIT,
                maxVisible: MESSAGE_PAGE_VISIBLE,
              },
            );
            if (bailIfStale()) return;
            await applyLoadedConversation(nextTarget.id, loaded);
            if (bailIfStale()) return;
          } catch (e) {
            // #10 修复：getMessages 失败不再静默——仍切走目标会话但清空消息，
            // 避免 UI 错位显示已删除会话的内容，并记录错误便于排查
            const { handleClientError } = await import("@/utils/handleError");
            handleClientError(
              e,
              {
                module: "stores:sessionSlice",
                action: "deleteChatSession:loadNext",
              },
              "warn",
            );
            await clearConversationState();
            activeId = null;
          }
          // 重新从当前状态获取 sessions，防止并发修改
          const nextList = get().chatSessions.filter((s) => s.id !== id);
          // F5（SESS-25）：currentSessionId 必须与**已加载消息**的会话同源。
          // 若 await 期间 nextTarget 已被删除/列表刷新，则改切到最新列表首项并重新加载消息。
          if (activeId && !nextList.some((s) => s.id === activeId)) {
            activeId = nextList[0]?.id ?? null;
          } else if (!activeId && nextList[0]) {
            activeId = nextList[0].id;
          }
          if (activeId && activeId !== nextTarget.id) {
            try {
              // #2916：并发变化回退另一会话时同样分页加载
              const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
                await import("@/stores/chat/chat-message-actions");
              const loaded = await sessionService.loadConversation(activeId, {
                limit: MESSAGE_PAGE_LIMIT,
                maxVisible: MESSAGE_PAGE_VISIBLE,
              });
              if (bailIfStale()) return;
              await applyLoadedConversation(activeId, loaded);
              if (bailIfStale()) return;
            } catch {
              // @ignore-catch — 切换后加载会话失败时清理内容状态
              await clearConversationState();
            }
          } else if (!activeId) {
            await clearConversationState();
          }
          set({
            chatSessions: nextList,
            currentSessionId: activeId,
            isLoading: false,
          });
        } else {
          await clearConversationState();
          set({
            chatSessions: get().chatSessions.filter((s) => s.id !== id),
            currentSessionId: null,
            isLoading: false,
          });
        }
      } else {
        set({
          chatSessions: get().chatSessions.filter((s) => s.id !== id),
          isLoading: false,
        });
      }

      // 同步删除 SessionHub 中的记录
      get().deleteSession(id);
    } catch (error) {
      const { handleClientError } = await import("@/utils/handleError");
      handleClientError(
        error,
        { module: "stores:sessionSlice", action: "deleteChatSession" },
        "warn",
      );
      set({ error: String(error), isLoading: false });
      // issue #1979：删除失败向上抛出，调用方可按真实失败计数/保留选中项
      throw error;
    }
  },

  renameChatSession: async (id: string, title: string) => {
    set({ isLoading: true, error: null });
    try {
      const { sessionService } = await import("@/services/sessionService");
      await sessionService.rename(id, title);
      const sessions = get().chatSessions.map((s) =>
        s.id === id ? { ...s, title, titleAutoGenerated: true } : s,
      );
      set({ chatSessions: sessions, isLoading: false });

      // 同步到 SessionHub
      get().renameSession(id, title);
      logger.info("renameChatSession:重命名成功", { sessionId: id, title });
    } catch (error) {
      const { handleClientError } = await import("@/utils/handleError");
      handleClientError(
        error,
        { module: "stores:sessionSlice", action: "renameChatSession" },
        "warn",
      );
      logger.warn("renameChatSession:重命名失败", {
        sessionId: id,
        title,
        error: String(error),
      });
      set({ error: String(error), isLoading: false });
    }
  },

  clearAllChatSessions: async () => {
    // G1 竞态修复：递增切换序号使进行中的 switchChatSession 过期（同 deleteChatSession）
    _switchSeq++;
    try {
      await chatCoordinator.stopMessage();
    } catch {
      // @ignore-catch — 全部清空时停止当前流失败忽略
    }

    // 方案 1（渐进 UI，2026-09-23）：后端批删内部仍是**逐条删除**（实测 ≈0.52s/条，
    // 734 条约需数分钟）。原实现要等 `batchDelete` 返回才 `set({ chatSessions: [] })`
    // ⇒ 这几分钟内列表一像素不动，用户体感"点了没反应"。现改为：
    // ① 先本地清空（列表 + Hub + 消息区）+ 置 `clearingCount` ⇒ 用户立刻看到列表清空；
    // ② 批删请求交给**后台任务**继续（不阻塞 UI），期间 UI 显示"正在删除 N 个会话…"；
    // ③ 请求结束：成功复位提示；部分失败如实告警；整体抛错则**回滚重拉**（不留假清空状态）。
    // A′（2026-09-23）：**作用域 = 前端判定的 id 列表**（消除前后端口径不一致）。
    // 方案 A（服务端按 `DELETE /v1/sessions?moduleType=chat` 过滤）真机失败：后端过滤键是
    // `metadata.moduleType`，而存量会话普遍缺失该字段，前端却是自行推导模块类型 ⇒ 两侧口径
    // 不一致（实测 734 条只删掉 2 条）。A′ 由前端**显式传 id 列表**，后端不做模块推断。
    //
    // P0-F（2026-12-22）：`chatSessions` 实际来自 /v1/sessions 全量列表（含 project/office 等
    // 模块会话）且只加载了分页首屏。原实现直接 map 全部 id ⇒ ① 误删项目/模块会话；
    // ② 分页外的 chat 会话永远删不掉（刷新后复活）。修复：
    //   ① 先加载剩余页（分页游标由后端 total 驱动）；
    //   ② 只取按统一换算入口判定为 chat 的会话作为批删目标；
    //   ③ 本地只移除目标，保留非 chat 会话。
    await get().loadAllChatSessions();
    const snapshot = get();
    const targetSessions = snapshot.chatSessions.filter(
      (s) =>
        resolveSessionModuleType(
          s.metadata as Record<string, unknown> | undefined,
          snapshot.sessions[s.id],
          s.workspaceId ?? "",
        ) === "chat",
    );
    const targetIdSet = new Set(targetSessions.map((s) => s.id));
    const targets = targetSessions.map((s) => s.id);
    if (targets.length === 0) {
      // 无目标会话：只复位本地状态，不发请求、不置进行中计数
      logger.info("clearAllChatSessions:无 chat 会话，跳过批删请求", {
        targetCount: 0,
      });
      set({ switching: false, isLoading: false, error: null });
      return;
    }

    // 阶段2：清空会话前先放弃全部挂起流（stopMessage 只停当前 UI 会话，
    // 非当前会话的挂起流需在此清理，防止等待者/控制器/ghostCheck 定时器泄漏）
    await Promise.all(
      targets.map((id) =>
        chatCoordinator.abortPausedStream(id).catch(() => {}),
      ),
    );
    // 清空历史时同步清理被删 chat 会话的排队消息
    await Promise.all(
      targets.map((id) =>
        chatCoordinator.clearSessionQueue(id).catch(() => {}),
      ),
    );

    // ① 立即清空本地状态：列表 + SessionHub 的 chat 记录（保留其他模块）+ 消息区。
    // 同时复位 switching（被过期的 switch 的 finally 不再重置 switching）。
    const nonChatSessions = Object.fromEntries(
      Object.entries(get().sessions).filter(([, v]) => v.moduleType !== "chat"),
    );
    set({
      chatSessions: get().chatSessions.filter((s) => !targetIdSet.has(s.id)),
      currentSessionId: null,
      // F7（SESS-27，2026-12-20）：清空历史必须同时清掉临时会话引用，否则下次
      // loadChatSessions 会把 currentTempSession 重新恢复为当前会话并显示旧消息。
      currentTempSession: null,
      sessions: nonChatSessions,
      switching: false,
      isLoading: false,
      clearingCount: targets.length,
      error: null,
    });
    try {
      await chatCoordinator.clearMessages();
    } catch {
      // @ignore-catch — 批量清空时清理消息失败忽略
    }
    // #2847/#2848：批量清空时回收被删会话运行时桶与控制态条目
    void import("@/stores/chat/sessionRuntimeStore").then(
      ({ useSessionRuntimeStore }) => {
        const store = useSessionRuntimeStore.getState();
        for (const id of targets) store.clearRuntime(id);
      },
    );
    void import("@/stores/sessionControlStore").then(
      ({ useSessionControlStore }) => {
        const store = useSessionControlStore.getState();
        for (const id of targets) store.removeSession(id);
      },
    );
    logger.info("clearAllChatSessions:本地已清空，后台继续批删", {
      targetCount: targets.length,
    });

    // ② 后台任务：批删请求不阻塞 UI。失败即上抛到本任务的 catch
    //（不保留"本地清空、磁盘残留"的假状态）
    void (async () => {
      try {
        const { sessionService } = await import("@/services/sessionService");
        const { deleted, failed } = await sessionService.batchDelete(targets);
        if (failed > 0) {
          // 如实记录实际失败数（不掩盖部分失败），并复用既有 toast 通道告知用户
          logger.warn("clearAllChatSessions:部分会话删除失败", {
            deleted,
            failed,
            targetCount: targets.length,
          });
          const { toastWarning } = await import("@/stores/toastStore");
          toastWarning(i18n.t("chat.clearPartialFailed", { count: failed }));
        } else {
          logger.info("clearAllChatSessions:清空完成", {
            deleted,
            targetCount: targets.length,
          });
        }
      } catch (error) {
        const { handleClientError } = await import("@/utils/handleError");
        handleClientError(
          error,
          { module: "stores:sessionSlice", action: "clearAllChatSessions" },
          "warn",
        );
        // 诚实回滚：本地已提前清空，从后端重拉真实列表——若后端确实没删成，列表会重新出现
        await get().loadChatSessions();
        set({ error: i18n.t("chat.clearHistoryFailed") });
      } finally {
        set({ clearingCount: 0 });
      }
    })();
  },
});

// ─── 辅助 ──────────────────────────────────────────────
function getNameByModuleType(type: string): string {
  const map: Record<string, string> = {
    chat: "对话",
    media: "媒体",
    office: "办公",
    calendar: "日历",
    translation: "翻译",
    knowledge: "知识库",
  };
  return map[type] ?? type;
}
