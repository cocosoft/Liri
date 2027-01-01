/**
 * useNotificationSSE — 通知中心 SSE 订阅 Hook
 *
 * **TB-5 修复（2026-09-23）**：不再自建 `EventSource`，改为订阅 **`sseService` 的单一事件源**。
 * 原实现 `new EventSource(`${getBackendBaseUrl()}/v1/events`)` 与 `sseService` 的 fetch 流**撞同一端点**
 * ⇒ 每个页面**两条常驻 SSE**（dev 与 prod 构建产物实测均为 2），且 `EventSource` **无法携带自定义
 * header** ⇒ 配置 `LIRI_API_SECRET` 时该连接会被判 401（`sseService.ts:82-85` 注释称 `/v1/events`
 * 白名单已随"改用 fetch 携带鉴权头"移除）。
 * 现统一走 `sseService`：连接/重连退避/心跳由它负责；本 Hook 只注册事件回调。
 *
 * - P0-5: 断线重连后增量补拉列表（游标）—— 改由 `sseService` 的 `connection:open` 事件驱动；
 * - P1-1: 监听 inbox:new/inbox:update，若属于当前打开的会话则刷新该会话消息（决策卡片实时出现）；
 * - 阶段A-遗留2: 监听 session:continued，系统续跑（yield 恢复 / SelfWake 唤醒）完成后刷新当前会话消息。
 * - P1（2026-11-04）: 监听 session:meta_updated，会话元数据（workMode / approvalMode /
 *   permissionMode / toolProfile…）变更后单条重取，补齐跨窗口/标签页回填
 *   （此前该广播**无任何订阅方**，另一端改完配置本端界面停留在旧值）。
 * - 2026-11-24: 监听 session:resumed（审批后续跑**启动**）⇒ 递增运行态探测信号，
 *   让 `useWaitState` 立即重拉 `/streaming`，浮动栏不再等续跑结束才出现。
 */

import { useEffect } from "react";
import { useNotificationStore } from "../stores/notificationStore";
import { useRootStore } from "../stores/root-store";
import { useChatStore } from "../stores/chat";
import { sessionService } from "../services/sessionService";
import { createClientScope, guardedCommit } from "../stores/chat/sessionScope";
import { sseService } from "../services/sseService";
import { useSleepNoticeStore } from "../stores/sleepNoticeStore";
import { useEstopStore } from "../stores/estopStore";
import { useResourceGovernorStore } from "../stores/resourceGovernorStore";
import { useOutputGuardStore } from "../stores/outputGuardStore";
import { usePendingApprovalsStore } from "../stores/pendingApprovalsStore";
import { MESSAGE_PAGE_LIMIT } from "../stores/chat/chat-message-actions";
import { useSessionControlStore } from "../stores/sessionControlStore";
import {
  INBOX_STATUS_PENDING,
  INBOX_STATUS_PROCESSING,
} from "@shared/types/inbox";

/**
 * P1（2026-11-04）：`session:meta_updated` 广播 → 单条会话重取并合并进列表。
 *
 * 背景：`PATCH /v1/sessions/:id/meta`（workMode / approvalMode / permissionMode / toolProfile…）
 * 会广播该事件，但前端此前**没有订阅方** ⇒ 另一端（另一窗口/标签页）改完配置后，
 * 本端界面一直显示旧值，直到整表刷新。这里补上单一订阅点。
 *
 * 为什么**重取**而不是直接套 payload：PATCH 体是 snake_case（`permission_mode`…），
 * 而会话对象用的是 `flattenSession` 的 camelCase 投影 —— 重取即复用**同一份映射**，
 * 避免第二套字段对照表漂移（CS01）。事件频率低（用户手动改配置），代价可忽略。
 */
function refreshSessionMeta(sessionId?: string): void {
  if (!sessionId) return;
  sessionService
    .get(sessionId)
    .then((session) => {
      if (!session) return;
      // 只更新列表里**已存在**的会话：不因一次元数据广播把陌生会话塞进列表
      const exists = useRootStore
        .getState()
        .chatSessions.some((s) => s.id === session.id);
      if (!exists) return;
      useRootStore.getState().upsertChatSession(session);
      // 2026-12-21：当前会话元数据变更（如 requires_action → active）⇒ 立即重拉运行态，
      // 状态栏徽标不必等 4s 轮询。
      if (useRootStore.getState().currentSessionId === session.id) {
        useChatStore.getState().nudgeRuntimeProbe();
      }
    })
    .catch(() => {
      /* 元数据回填失败静默：下次刷新或重开页面仍会拿到服务端值 */
    });
}

// #2859：高频 SSE 事件按会话合并去抖（同窗口最多刷新一次）
const pendingRefreshTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

/** P1-1: inbox 事件若属于当前打开的会话，则刷新该会话消息（追加/更新 InboxBlock） */
function refreshSessionIfActive(sessionId?: string): void {
  if (!sessionId) return;
  const current = useRootStore.getState().currentSessionId;
  if (sessionId !== current) return;
  if (pendingRefreshTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    pendingRefreshTimers.delete(sessionId);
    if (useRootStore.getState().currentSessionId !== sessionId) return;
    const scope = createClientScope(sessionId);
    // #2859：只拉最近一页消息（limit/maxVisible 与 loadConversation 首屏同口径），
    // 不再在长会话事件风暴中全量 getMessages。
    sessionService
      .loadConversation(sessionId, {
        limit: MESSAGE_PAGE_LIMIT,
        maxVisible: MESSAGE_PAGE_LIMIT,
      })
      .then(({ messages }) => {
        // U-05 残余（2026-10-19）：事件刷新是**增量**更新 —— 用 merge 保留已加载的更早
        // 历史与分页游标（原 `loadMessages` 整表替换会丢历史并让 oldestSeq 错位）。
        // 竞态防护：请求期间切换会话或同会话 epoch 推进 ⇒ 丢弃旧刷新。
        guardedCommit(
          scope,
          () => ({
            sessionId: useRootStore.getState().currentSessionId,
            messages: useChatStore.getState().messages,
          }),
          () => useChatStore.getState().mergeRefreshedMessages(messages),
        );
      })
      .catch(() => {
        /* 会话消息刷新失败静默，用户可在下次打开会话时看到 */
      });
  }, 150);
  pendingRefreshTimers.set(sessionId, timer);
}

export function useNotificationSSE() {
  const handleSseNew = useNotificationStore((s) => s.handleSseNew);
  const handleSseUpdate = useNotificationStore((s) => s.handleSseUpdate);
  const handleSseDelete = useNotificationStore((s) => s.handleSseDelete);
  const handleSseCount = useNotificationStore((s) => s.handleSseCount);
  const loadCounts = useNotificationStore((s) => s.loadCounts);
  const syncLatest = useNotificationStore((s) => s.syncLatest);

  useEffect(() => {
    // 各事件处理器：入参即 sseService 解析后的对象（无需再 JSON.parse）
    const onNew = (data: unknown): void =>
      handleSseNew(data as Parameters<typeof handleSseNew>[0]);
    const onUpdate = (data: unknown): void =>
      handleSseUpdate(data as Parameters<typeof handleSseUpdate>[0]);
    const onDelete = (data: unknown): void =>
      handleSseDelete(data as Parameters<typeof handleSseDelete>[0]);
    const onCount = (data: unknown): void =>
      handleSseCount(data as Parameters<typeof handleSseCount>[0]);
    // 过期 ⇒ 复用 update 通道标记为 expired（沿用原实现语义）
    const onExpired = (data: unknown): void =>
      handleSseUpdate({
        ...(data as Record<string, unknown>),
        status: "expired",
        updated_at: Date.now() / 1000,
      } as Parameters<typeof handleSseUpdate>[0]);
    const onBulkUpdated = (): void => {
      void loadCounts();
    };

    // P1-1: Inbox 决策事件 → 若属当前会话则实时刷新（决策卡片流式出现）
    // 2026-12-12：同时刷新「全局待审批」角标/列表 —— HTTP 直调等非聊天回合的卡
    // 只在这里可见，否则要等用户手动打开面板才知道有新的待审批。
    const onInboxNew = (data: unknown): void => {
      refreshSessionIfActive((data as { sessionId?: string }).sessionId);
      void usePendingApprovalsStore.getState().load({ silent: true });
    };
    const onInboxUpdate = (data: unknown): void => {
      const payload = data as {
        id?: string;
        status?: string;
        sessionId?: string;
      };
      // 2026-12-21：卡进入终态（过期/已处理/关闭）⇒ 立即从全局待审批列表移除，
      // 不等后台全量刷新（避免审批栏/角标短时间仍显示已失效的卡）。
      if (
        typeof payload?.id === "string" &&
        typeof payload?.status === "string" &&
        payload.status !== INBOX_STATUS_PENDING &&
        payload.status !== INBOX_STATUS_PROCESSING
      ) {
        usePendingApprovalsStore.getState().removeItem(payload.id);
      }
      refreshSessionIfActive(payload?.sessionId);
      if (
        payload?.sessionId &&
        useRootStore.getState().currentSessionId === payload.sessionId
      ) {
        // 审批已落定/过期 ⇒ 立即重拉运行态，状态栏不再停留在「待审批」
        useChatStore.getState().nudgeRuntimeProbe();
      }
      void usePendingApprovalsStore.getState().load({ silent: true });
    };

    // 阶段 A（遗留项 2）：系统续跑完成后端广播 → 命中当前打开会话则重拉消息
    const onSessionContinued = (data: unknown): void => {
      const id = (data as { id?: string }).id;
      refreshSessionIfActive(id);
      if (id && useRootStore.getState().currentSessionId === id) {
        useChatStore.getState().nudgeRuntimeProbe();
      }
    };

    /**
     * 2026-12-21：审批过期收口广播 → 刷新当前会话消息（卡块状态已回填）与运行态，
     * 修复「卡片已过期但时间线锚点/状态栏仍显示待审批」的刷新竞态。
     */
    const onSessionApprovalExpired = (data: unknown): void => {
      const d = data as { id?: string; sessionId?: string };
      const id = d.sessionId ?? d.id;
      if (!id) return;
      refreshSessionIfActive(id);
      if (useRootStore.getState().currentSessionId === id) {
        useChatStore.getState().nudgeRuntimeProbe();
      }
    };

    /**
     * 2026-11-24（会话 `session_mwurduuh1b0b38db30`）：审批后续跑**启动**广播。
     *
     * 续跑期间没有客户端 SSE 连接（批准前那条 chatStream 已收尾），前端此前要等
     * `session:continued`（**完成**）才知道会话跑过 ⇒ 浮动栏整段消失。这里只递增运行态
     * 探测信号（`useWaitState` 立即拉 `/streaming` 并转入后台运行轮询），
     * **不刷新消息**（正文以落盘为准，避免与续跑写入竞态）。
     */
    const onSessionResumed = (data: unknown): void => {
      const id = (data as { id?: string }).id;
      if (!id) return;
      if (useRootStore.getState().currentSessionId !== id) return;
      useChatStore.getState().nudgeRuntimeProbe();
    };

    // 2026-11-11（P4）：历史消息的读时覆盖 / 编辑完成后端广播 → 命中当前会话则重拉消息
    // （否则界面停留在旧气泡，只能手动刷新）
    const onMessagesUpdated = (data: unknown): void =>
      refreshSessionIfActive((data as { sessionId?: string }).sessionId);

    // P1（2026-11-04）：会话元数据变更（workMode / approvalMode / permissionMode / toolProfile…）
    // → 单条重取并合并，跨窗口/标签页回填（此前无订阅方 ⇒ 界面停留在旧值）
    const onSessionMetaUpdated = (data: unknown): void =>
      refreshSessionMeta((data as { id?: string }).id);

    // 2026-12-27 Issue #1006：压缩应用广播 ⇒ 当前会话重取消息（摘要/折叠视图同步）
    const onSessionCompacted = (data: unknown): void =>
      refreshSessionIfActive((data as { id?: string }).id);

    // 休眠检测：后端推送后弹出"是否继续执行积压任务"提示
    const onSleepDetected = (data: unknown): void => {
      const d = data as {
        detectedAt?: unknown;
        lagMs?: unknown;
        pendingCount?: unknown;
      };
      useSleepNoticeStore.getState().setNotice({
        detectedAt:
          typeof d.detectedAt === "number" ? d.detectedAt : Date.now(),
        lagMs: typeof d.lagMs === "number" ? d.lagMs : 0,
        pendingCount: typeof d.pendingCount === "number" ? d.pendingCount : 0,
      });
    };

    // P3-4：全局暂停（ESTOP）状态变更 → 聊天区横幅即时同步
    const onEstopChanged = (data: unknown): void => {
      const d = data as {
        engaged?: boolean;
        state?: { reason?: string; engagedAt?: string } | null;
      };
      useEstopStore.getState().setStatus(d.engaged === true, d.state ?? null);
    };

    // PC-2：跨会话资源治理事件（抢占 / 排队 / 放行）→ 会话级提示条即时同步
    const onResourceGovernor = (data: unknown): void => {
      useResourceGovernorStore.getState().applyEvent(data);
    };

    // PC-1：输出护栏结果（打码 / 阻断）→ 消息级标注即时同步
    const onOutputGuard = (data: unknown): void => {
      useOutputGuardStore.getState().applyEvent(data);
    };

    // Phase 1：Host-wide session/control（baseline + 增量帧）→ per-session 控制态分桶
    const onSessionControl = (data: unknown): void => {
      useSessionControlStore
        .getState()
        .applyFrame(data as Parameters<
          ReturnType<typeof useSessionControlStore.getState>["applyFrame"]
        >[0]);
    };

    // P0-5：连接建立/重建后增量补拉列表 + 刷新计数（原先依赖 `EventSource.onopen`）
    const onConnectionOpen = (): void => {
      void syncLatest();
      loadCounts();
      void usePendingApprovalsStore.getState().load({ silent: true });
      // #2748：SSE 重连成功 ⇒ 立即重拉当前会话运行态；若仍在后台跑（attachable），
      // 由 ChatArea 的自动接入逻辑接管，避免 30s 宽限期满被服务端中止本轮。
      useChatStore.getState().nudgeRuntimeProbe();
    };

    sseService.on("notification:new", onNew);
    sseService.on("notification:update", onUpdate);
    sseService.on("notification:delete", onDelete);
    sseService.on("notification:count", onCount);
    sseService.on("notification:expired", onExpired);
    sseService.on("notification:bulk-updated", onBulkUpdated);
    sseService.on("inbox:new", onInboxNew);
    sseService.on("inbox:update", onInboxUpdate);
    sseService.on("session:continued", onSessionContinued);
    sseService.on("session:approval_expired", onSessionApprovalExpired);
    sseService.on("session:resumed", onSessionResumed);
    sseService.on("session:meta_updated", onSessionMetaUpdated);
    sseService.on("session:compacted", onSessionCompacted);
    sseService.on("session:control", onSessionControl);
    sseService.on("messages:updated", onMessagesUpdated);
    sseService.on("system:sleep_detected", onSleepDetected);
    sseService.on("system:estop_changed", onEstopChanged);
    sseService.on("system:resource_governor", onResourceGovernor);
    sseService.on("system:output_guard", onOutputGuard);
    sseService.on("connection:open", onConnectionOpen);

    return () => {
      sseService.off("notification:new", onNew);
      sseService.off("notification:update", onUpdate);
      sseService.off("notification:delete", onDelete);
      sseService.off("notification:count", onCount);
      sseService.off("notification:expired", onExpired);
      sseService.off("notification:bulk-updated", onBulkUpdated);
      sseService.off("inbox:new", onInboxNew);
      sseService.off("inbox:update", onInboxUpdate);
      sseService.off("session:continued", onSessionContinued);
      sseService.off("session:approval_expired", onSessionApprovalExpired);
      sseService.off("session:resumed", onSessionResumed);
      sseService.off("session:meta_updated", onSessionMetaUpdated);
      sseService.off("session:compacted", onSessionCompacted);
      sseService.off("session:control", onSessionControl);
      sseService.off("messages:updated", onMessagesUpdated);
      sseService.off("system:sleep_detected", onSleepDetected);
      sseService.off("system:estop_changed", onEstopChanged);
      sseService.off("system:resource_governor", onResourceGovernor);
      sseService.off("system:output_guard", onOutputGuard);
      sseService.off("connection:open", onConnectionOpen);
    };
  }, [
    handleSseNew,
    handleSseUpdate,
    handleSseDelete,
    handleSseCount,
    loadCounts,
    syncLatest,
  ]);
}
