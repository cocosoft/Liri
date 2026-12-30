/**
 * ChatCoordinator — 会话生命周期协调器
 *
 * 在 sessionSlice 和 chat store 之间建立单向依赖，消除 10+ 处
 * `await import("@/stores/chat")` 分散引用。
 *
 * 通过懒加载 getChatStore() 避免模块级循环依赖（chat → chatCoordinator → chat）。
 * 首次调用时一次性解析，后续调用复用缓存的 getter。
 */
import type { Message } from "@/types";
import type { ChatState } from "./index";
import {
  startChatSessionFollow,
  type ChatSessionFollowBridgeHandle,
} from "./chat-session-follow";
import { createClientScope, isScopeCurrent } from "./sessionScope";

// ─── 懒加载 chat store ─────────────────────────────────
// 不能直接从 ./index 静态 import useChatStore，因为会导致模块循环：
//   sessionSlice → chatCoordinator → chat/index → chat-message → chatCoordinator

let _chatStoreGetter: (() => ChatState) | null = null;

async function _ensureChatStore(): Promise<() => ChatState> {
  if (!_chatStoreGetter) {
    const mod = await import("./index");
    _chatStoreGetter = () => mod.useChatStore.getState();
  }
  return _chatStoreGetter;
}

// ─── 公开 API ──────────────────────────────────────────

let activeChatFollow: ChatSessionFollowBridgeHandle | null = null;
let followGeneration = 0;
let refreshInFlight: Promise<void> | null = null;
let refreshInFlightSession: string | null = null;

function stopActiveChatFollow(): void {
  activeChatFollow?.stop();
  activeChatFollow = null;
}

function maxKnownSeq(messages: Message[]): number {
  let maxSeq = 0;
  for (const message of messages) {
    const seq = message.lastEventSeq ?? message.firstEventSeq ?? 0;
    if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

async function performRefreshCurrentSession(
  sessionId: string,
): Promise<void> {
  const getChat = await _ensureChatStore();
  const chat = getChat();
  if (chat.isStreaming) return;
  if (chat.messages.length > 0 && chat.messages[0]?.session_id !== sessionId) {
    return;
  }
  const scope = createClientScope(sessionId);
  const { sessionService } = await import("@/services/sessionService");
  const { MESSAGE_PAGE_LIMIT, MESSAGE_PAGE_VISIBLE } =
    await import("./chat-message-actions");
  const loaded = await sessionService.loadConversation(sessionId, {
    limit: MESSAGE_PAGE_LIMIT,
    maxVisible: MESSAGE_PAGE_VISIBLE,
  });
  const current = getChat();
  if (
    !isScopeCurrent(scope, { sessionId, messages: current.messages }) ||
    (current.messages.length > 0 &&
      current.messages[0]?.session_id !== sessionId) ||
    current.isStreaming
  ) {
    return;
  }
  current.setMessages(loaded.messages);
  current.setHasOlder(loaded.hasMore);
  current.setOldestSeq(
    loaded.hasMore
      ? (loaded.messages[0]?.firstEventSeq ??
          loaded.messages[0]?.lastEventSeq ??
          null)
      : null,
  );
  current.setHistoryPaging(
    loaded.nextCursor ?? null,
    loaded.projectionRevision ?? null,
  );
}

/**
 * Follow 触发时重载当前会话最新一页；复用 chat store setMessages 的整表归一化，
 * 在 await 前后用 sessionScope 守卫，禁止旧会话结果写入新会话；同一会话 single-flight。
 */
function refreshCurrentSessionMessages(sessionId: string): Promise<void> {
  if (refreshInFlight && refreshInFlightSession === sessionId) {
    return refreshInFlight;
  }
  const run = performRefreshCurrentSession(sessionId);
  refreshInFlight = run;
  refreshInFlightSession = sessionId;
  const cleanup = (): void => {
    if (refreshInFlight === run) {
      refreshInFlight = null;
      refreshInFlightSession = null;
    }
  };
  void run.then(cleanup, cleanup);
  return run;
}

export const chatCoordinator = {
  /** 停止当前流式响应 */
  async stopMessage(): Promise<void> {
    const getChat = await _ensureChatStore();
    getChat().stopMessage();
  },

  /**
   * #2684：切换会话前**解除本地订阅**（不是用户停止）+ flush 待保存 blocks。
   * 后端通过断连宽限继续后台运行，切回时自动 attach 追平。
   */
  async detachAndFlush(): Promise<Message[]> {
    const getChat = await _ensureChatStore();
    const chat = getChat();
    const sid =
      chat.messages[0]?.session_id ?? chat.activeStreamSessionId ?? "";
    if (sid && !chat.pausedStreams[sid]) {
      chat.detachStream(sid);
    }
    await chat.flushPendingSaves();
    return chat.messages;
  },

  /** 安全停止流 + 落盘待保存 blocks，返回当前消息快照 */
  async stopAndFlush(): Promise<Message[]> {
    const getChat = await _ensureChatStore();
    const chat = getChat();
    const sid = chat.messages[0]?.session_id ?? "";
    // 阶段2：挂起中的流不中止（切会话不杀 paused —— 等后端恢复自动续传，
    // 避免切走再切回进度丢失）；但仍需 flush 待保存 blocks（写前持久化）。
    // 挂起流只能由用户点"停止/放弃"（stopMessageImpl 的 paused 分支）显式放弃。
    if (!(sid && chat.pausedStreams[sid])) {
      chat.stopMessage();
    }
    await chat.flushPendingSaves();
    return chat.messages;
  },

  /** 阶段2: 放弃指定会话的挂起流（删除会话前调用，防止挂起等待者/控制器/ghostCheck 定时器泄漏） */
  async abortPausedStream(sessionId: string): Promise<void> {
    const getChat = await _ensureChatStore();
    getChat().abortPausedStream(sessionId);
  },

  /** 清理指定会话的排队消息（或清空全部队列） */
  async clearSessionQueue(sessionId?: string): Promise<void> {
    const getChat = await _ensureChatStore();
    getChat().clearSessionQueue(sessionId);
  },

  /** 加载新会话消息到 chat store（空会话需显式传 sessionId 以保持 Follow 订阅） */
  async loadMessages(
    messages: Message[],
    sessionId?: string,
  ): Promise<void> {
    const generation = ++followGeneration;
    stopActiveChatFollow();
    const getChat = await _ensureChatStore();
    if (generation !== followGeneration) return;
    getChat().setMessages(messages);
    if (generation !== followGeneration) {
      stopActiveChatFollow();
      return;
    }
    const effectiveSessionId = sessionId ?? messages[0]?.session_id;
    if (!effectiveSessionId) return;
    activeChatFollow = startChatSessionFollow({
      sessionId: effectiveSessionId,
      initialCursorSeq: maxKnownSeq(messages),
      isStreaming: () => getChat().isStreaming,
      refreshMessages: () =>
        refreshCurrentSessionMessages(effectiveSessionId),
    });
  },

  /**
   * U-05 残余（2026-10-19）：增量刷新当前会话消息（事件驱动：审批续跑 / 通知更新）。
   * 与 `loadMessages` 的区别：保留已加载的更早历史与分页游标。
   */
  async mergeRefreshedMessages(messages: Message[]): Promise<void> {
    const getChat = await _ensureChatStore();
    getChat().mergeRefreshedMessages(messages);
  },

  /** 清空当前消息 */
  async clearMessages(): Promise<void> {
    followGeneration += 1;
    stopActiveChatFollow();
    const getChat = await _ensureChatStore();
    getChat().clearMessages();
  },
};
