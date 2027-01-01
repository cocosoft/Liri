/**
 * Chat Message Slice — 消息操作实现（regenerate / retry / stop / delete / rollback / recovery）
 *
 * 从 chat-message.slice.ts 拆出（R04-001 文件行数限制治理）。
 * 均为围绕 messages 的轻量操作，通过 set/get 读写 store。
 */
import { sessionService } from "@/services/sessionService";
import { getSessionRuntimeStatus } from "@/services/sessionRuntimeService";
import { chatService, truncateMessages } from "@/services/chatService";
import { useFeatureFlagStore } from "@/stores/featureFlags";
import { handleClientError } from "@/utils/handleError";
import { createLogger } from "@/utils/logger";
import i18n from "@/i18n";
import {
  isCurrentUiSession,
  markStreamDetached,
  removeStreamController,
} from "./chat-message-shared";
import { stopSessionStream } from "@/services/sessionRuntimeService";
import { setMessagesImpl } from "./chat-message-set-messages";
import { getHasPendingSave, flushSaveBlocks } from "./chat-history.slice";
import {
  createClientScope,
  guardedCommit,
  isScopeCurrent,
} from "./sessionScope";
import type { MessageSet, MessageGet } from "./chat-message.types";
import { EventBasedStreamAggregator } from "./streaming/EventBasedStreamAggregator";
import { ReplayUpdateBatcher } from "./streaming/replayUpdateBatcher";
import { useSessionRuntimeStore } from "./sessionRuntimeStore";

const logger = createLogger("stores:chat:message");

/** 保存中止恢复检查点（fire-and-forget，供 stopMessage 使用） */
function saveAbortCheckpoint(sessionId: string): void {
  // W6 收尾（2026-08-31）：改走统一 http 客户端（Tauri 下 Rust 代理注入密钥）
  import("../../services/httpClient")
    .then(async ({ http }) => {
      await http
        .post(`/v1/sessions/${sessionId}/checkpoints/latest`, {
          label: `abort_${Date.now()}`,
          autoCreated: true,
          metadata: { abortRecovery: true },
        })
        .catch((err) => {
          handleClientError(
            err,
            {
              module: "stores:chat:message",
              action: "stopMessage:saveCheckpoint",
            },
            "warn",
          );
        });
    })
    .catch(() => {
      /* httpClient 动态加载失败，静默忽略 */
    });
}

/**
 * 检测工作模式：从会话级 workMode 读取 Plan/Do 模式（源：Session.workMode 展平）。
 *
 * N-10（2026-11-06 真机长程任务）：**缺省改为 `do`**（原为 `plan`）。
 *
 * 原口径来自 2026-09-14 的产品决定「聊天默认 plan」，前提是输入区有 Plan/Do 两态开关
 * 供用户切换；2026-11-05「前端控制面简化 A′ v2」把该开关从输入区移除后，缺省 plan 变成
 * **不可逃避**的默认：新建会话的第一条消息必然带 `work_mode=plan`，模型于是按
 * 「只规划、不调用有副作用的写工具」行事 —— 实测（`session_mw4xn1o6cb5281eb70`）用户明确
 * 要求"完整开发一个游戏"，模型只做只读探查、零交付，且界面看不出原因。
 *
 * 现在：**不带显式 workMode 的普通会话按 `do` 执行**；`plan` 仍由「工作空间会话」
 * （后端 `workspaces-handlers` 创建时写入 `metadata.workMode='plan'`）或显式
 * `PATCH /v1/sessions/:id/meta { work_mode: 'plan' }` 提供。
 */
export async function resolveWorkMode(
  sessionId?: string,
): Promise<"plan" | "do"> {
  if (!sessionId) return "do";
  try {
    const { useSessionStore } = await import("../sessionStore");
    const session = useSessionStore
      .getState()
      .sessions.find((item) => item.id === sessionId);
    return session?.workMode ?? "do";
  } catch (err) {
    handleClientError(
      err,
      {
        module: "stores:chat:message",
        action: "resolveWorkMode",
      },
      "warn",
    );
    return "do";
  }
}

/**
 * 重新生成指定 AI 回复（#2 修复）：
 * 原实现忽略点击哪条、永远找"最后一条 user 消息"截断重发——对历史消息点
 * 重新生成会误删其后所有对话（数据丢失），且重发的是最后一条回复。
 * 现在基于点击的 assistant 消息 id 定位其前置用户消息，只截断到该条。
 */
export async function regenerateMessageImpl(
  set: MessageSet,
  get: MessageGet,
  assistantMsgId?: string,
  sessionId?: string,
): Promise<void> {
  const { messages, isStreaming } = get();

  // 边界条件1：防止重复生成（流式输出中）
  if (isStreaming) {
    logger.warn("regenerateMessage: 流式输出中，忽略重新生成请求");
    return;
  }

  if (messages.length < 2) return;

  // 定位目标用户消息：优先基于点击的 assistant 消息向前找
  let targetUserIdx = -1;
  if (assistantMsgId) {
    const aiIdx = messages.findIndex((m) => m.id === assistantMsgId);
    if (aiIdx !== -1) {
      for (let i = aiIdx - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          targetUserIdx = i;
          break;
        }
      }
    }
  }
  // 兼容未传 assistantMsgId 的调用方：回退到最后一条 user 消息
  if (targetUserIdx === -1) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        targetUserIdx = i;
        break;
      }
    }
  }
  if (targetUserIdx === -1) return;

  const userMsg = messages[targetUserIdx];
  const content = typeof userMsg.content === "string" ? userMsg.content : "";

  // 边界条件2：空消息不重新生成
  if (!content.trim()) {
    logger.warn("regenerateMessage: 用户消息为空，跳过重新生成");
    return;
  }

  // 边界条件3：中止本会话的旧流（P2-2: 只影响本会话）
  const sid = sessionId || messages[0]?.session_id || "default";
  const scope = createClientScope(sid);
  const prevController = get().streamControllers[sid];
  if (prevController) {
    prevController.abort();
  }

  // 移除目标 user 消息之后的 AI 回复（含可能的部分生成空消息），然后重新发送
  const truncated = messages.slice(0, targetUserIdx + 1);
  const nextControllers = removeStreamController(get().streamControllers, sid);
  set({
    messages: truncated,
    isStreaming: Object.keys(nextControllers).length > 0,
    isSending: false,
    isInputBlocked: false,
    streamControllers: nextControllers,
  });

  // AB-13 修复：同步截断后端持久化消息（regenerate 场景）。
  // fire-and-forget 不阻塞重新生成；旧流刚 abort，后端流式标记可能未清，
  // 若返回 409 仅记录日志，不影响本轮回显（下一轮编辑/重载时再截断）。
  truncateMessages(sid, userMsg.id).catch((e) =>
    handleClientError(
      e,
      { module: "stores:chat:message", action: "regenerateTruncate" },
      "warn",
    ),
  );

  // 检测工作模式：若当前工作项活跃，传递 Plan/Do 模式到后端
  const workMode = await resolveWorkMode(sessionId || userMsg.session_id);
  // 等待工作模式解析期间切换会话/推进 epoch ⇒ 不再向旧会话启动新的流
  if (!isScopeCurrent(scope, get())) {
    logger.warn("regenerateMessage: 会话作用域已变化，放弃旧会话重新生成", {
      sessionId: sid,
    });
    return;
  }

  try {
    await get().streamMessage(
      content,
      sessionId || userMsg.session_id,
      workMode,
      undefined,
      userMsg.id, // AB-4 修复：复用原用户消息 id，避免重复显示/双写
    );
  } catch (error) {
    handleClientError(
      error,
      { module: "stores:chat:message", action: "regenerateMessage" },
      "warn",
    );
    guardedCommit(scope, get, () =>
      set({
        error: String(error),
        isSending: false,
        isInputBlocked: false,
        isStreaming: Object.keys(get().streamControllers).length > 0,
      }),
    );
  }
}

/**
 * 重试出错的请求：传入出错的 assistant 消息 ID，找到前置用户消息重新发送
 */
export async function retryFromErrorImpl(
  set: MessageSet,
  get: MessageGet,
  assistantMsgId: string,
  sessionId?: string,
): Promise<void> {
  const { messages, isStreaming } = get();

  // 边界条件1：防止重复重试（流式输出中）
  if (isStreaming) {
    logger.warn("retryFromError: 流式输出中，忽略重试请求");
    return;
  }

  const aiIdx = messages.findIndex((m) => m.id === assistantMsgId);
  if (aiIdx === -1) {
    // 边界：assistant 消息不在当前消息列表（会话切换/消息被清除/列表未含该消息）
    logger.warn("retryFromError: 目标 assistant 消息不存在，跳过重试", {
      assistantMsgId,
      sessionId: sessionId ?? null,
      messageCount: messages.length,
    });
    return;
  }

  // M1-INV③（2026-08-31）：retry 尾部守卫——仅允许重试尾部 turn。
  // 目标 assistant 之后若已开启新对话（存在后续 user/assistant 消息），
  // 下方 slice(0, userMsgIdx+1) 会静默截掉正常对话，必须拒绝。
  // system/tool 附属消息不构成新 turn，不触发拒绝。
  const hasLaterTurn = messages
    .slice(aiIdx + 1)
    .some((m) => m.role === "user" || m.role === "assistant");
  if (hasLaterTurn) {
    logger.warn(
      "retryFromError: 目标消息非尾部 turn，拒绝重试（防截断后续正常对话）",
      {
        assistantMsgId,
        sessionId: sessionId ?? null,
        aiIdx,
        laterCount: messages.length - aiIdx - 1,
      },
    );
    return;
  }

  // 向前找到最近的一条 user 消息
  let userMsgIdx = -1;
  for (let i = aiIdx - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      userMsgIdx = i;
      break;
    }
  }
  if (userMsgIdx === -1) {
    // 边界：assistant 消息之前没有 user 消息（异常消息序列/首条即 assistant）
    logger.warn("retryFromError: 未找到前置 user 消息，跳过重试", {
      assistantMsgId,
      sessionId: sessionId ?? null,
      aiIdx,
    });
    return;
  }

  const userMsg = messages[userMsgIdx];
  const content = typeof userMsg.content === "string" ? userMsg.content : "";

  // 边界条件2：空消息不重试
  if (!content.trim()) {
    logger.warn("retryFromError: 用户消息为空，跳过重试", {
      assistantMsgId,
      userMsgId: userMsg.id,
      userMsgIdx,
    });
    return;
  }

  // 边界条件3：中止本会话的旧流（P2-2: 只影响本会话）
  const sid = sessionId || messages[0]?.session_id || "default";
  const scope = createClientScope(sid);
  const prevController = get().streamControllers[sid];
  if (prevController) {
    logger.debug("retryFromError: 中止本会话旧流", { sid, assistantMsgId });
    prevController.abort();
  }

  // 移除该用户消息及其之后的所有消息（含可能的部分生成空消息），然后重新发送
  const truncated = messages.slice(0, userMsgIdx + 1);
  const nextControllers = removeStreamController(get().streamControllers, sid);
  set({
    messages: truncated,
    isStreaming: Object.keys(nextControllers).length > 0,
    isSending: false,
    isInputBlocked: false,
    streamControllers: nextControllers,
  });

  // AB-13 修复：同步截断后端持久化消息（retry 场景），同 regenerate 一致
  truncateMessages(sid, userMsg.id).catch((e) =>
    handleClientError(
      e,
      { module: "stores:chat:message", action: "retryTruncate" },
      "warn",
    ),
  );

  try {
    // 修复 BUG F3: 检测工作模式，传递给 streamMessage
    const workMode = await resolveWorkMode(sessionId || userMsg.session_id);
    // 等待工作模式解析期间切换会话/推进 epoch ⇒ 不再向旧会话启动新的流
    if (!isScopeCurrent(scope, get())) {
      logger.warn("retryFromError: 会话作用域已变化，放弃旧会话重试", {
        sessionId: sid,
      });
      return;
    }
    await get().streamMessage(
      content,
      sessionId || userMsg.session_id,
      workMode,
      undefined,
      userMsg.id, // AB-4 修复：复用原用户消息 id，避免重复显示/双写
    );
    logger.info("retryFromError: 重发成功", {
      assistantMsgId,
      sessionId: sessionId || userMsg.session_id,
      userMsgId: userMsg.id,
      truncatedTo: userMsgIdx + 1,
      workMode,
    });
  } catch (error) {
    handleClientError(
      error,
      { module: "stores:chat:message", action: "retryFromError" },
      "warn",
    );
    guardedCommit(scope, get, () =>
      set({
        error: String(error),
        isSending: false,
        isInputBlocked: false,
        isStreaming: Object.keys(get().streamControllers).length > 0,
      }),
    );
  }
}

/**
 * B-C1 修复：真「继续生成」——以点击的 AI 消息为回复引用，自动发送"请继续"指令，
 * 后端以整轮对话（含该消息）为上下文，AI 接着输出（区别于旧"仅设为引用、需用户自己输入"）。
 */
export async function continueGenerationImpl(
  set: MessageSet,
  get: MessageGet,
  assistantMsgId: string,
  sessionId?: string,
  prompt?: string,
): Promise<void> {
  const { messages, isStreaming } = get();

  // 边界条件1：流式输出中（含其他会话并行流）忽略，防重复生成
  if (isStreaming) {
    logger.warn("continueGeneration: 流式输出中，忽略继续生成请求");
    return;
  }

  const aiMsg = messages.find((m) => m.id === assistantMsgId);
  if (!aiMsg || aiMsg.role !== "assistant") return;

  const sid = sessionId || aiMsg.session_id || messages[0]?.session_id;
  if (!sid) return;

  const scope = createClientScope(sid);
  // 以该 AI 消息为回复引用（用户消息带 replyToId，AI 可见引用内容），
  // pendingReplyToId 由 streamMessageImpl 消费后自动清空
  set({ pendingReplyToId: assistantMsgId });

  try {
    await get().streamMessage(prompt || i18n.t("chat.continuePrompt"), sid);
  } catch (error) {
    handleClientError(
      error,
      { module: "stores:chat:message", action: "continueGeneration" },
      "warn",
    );
    guardedCommit(scope, get, () =>
      set({
        error: String(error),
        isSending: false,
        isInputBlocked: false,
        isStreaming: Object.keys(get().streamControllers).length > 0,
      }),
    );
  }
}

/**
 * 取消当前流式请求（J1）
 */
export async function stopMessageImpl(
  set: MessageSet,
  get: MessageGet,
): Promise<void> {
  // P2-2: 仅中止当前 UI 会话的流，其他会话流不受影响
  const state = get();
  // P1-15（2026-12-22）：以当前 UI 会话为唯一目标（messages[0].session_id）；
  // 全局 activeStreamSessionId 可能指向其他后台流，不得据此停错会话。
  // #2845：消息区为空（新建/已清空）时不得回退 activeStreamSessionId，否则会误中止后台会话流。
  const sessionId = state.messages[0]?.session_id ?? "";
  if (!sessionId) return;
  // P1-21：挂起流 controller 在 pausedStreams 中，必须先于 streamControllers 判定
  if (state.pausedStreams[sessionId]) {
    logger.warn("stopMessage: 挂起中的流被用户放弃", { sessionId });
    get().abortPausedStream(sessionId);
    // #2840：等待后端停止确认，删除运行中会话不会抢在 stop 完成前触发 409
    await stopSessionStream(sessionId).catch((e) =>
      handleClientError(
        e,
        { module: "stores:chat:message", action: "stopMessage:stopPausedBackend" },
        "warn",
      ),
    );
    return;
  }
  const controller = state.streamControllers[sessionId];
  if (controller) {
    // P2-6: 保存中止恢复点（fire-and-forget，不阻塞 UI）
    if (sessionId) {
      const assistantMsg = [...state.messages]
        .reverse()
        .find((m) => m.role === "assistant");
      if (assistantMsg) {
        saveAbortCheckpoint(sessionId);
      }
    }

    controller.abort();
    // #2684/#2690：显式停止必须立即中止后端；传输断开才进入宽限 detach
    // #2840：保留后端停止确认 Promise，调用方（如删除会话）可等待完成后再 DELETE
    const stopBackendPromise = stopSessionStream(sessionId).catch((e) =>
      handleClientError(
        e,
        { module: "stores:chat:message", action: "stopMessage:stopBackend" },
        "warn",
      ),
    );
    const nextControllers = removeStreamController(
      get().streamControllers,
      sessionId,
    );
    set({
      isStreaming: Object.keys(nextControllers).length > 0,
      isSending: false,
      isInputBlocked: false,
      streamingStatus: "",
      streamControllers: nextControllers,
    });
    useSessionRuntimeStore.getState().patchRuntime(sessionId, {
      isStreaming: nextControllers[sessionId] !== undefined,
      isSending: false,
      streamingStatus: "",
      executionPhase: null,
    });
    // #2840：等待后端 /stop-stream 确认后再允许调用方删除/排空队列
    await stopBackendPromise;
    // 消息排队：停止后也消费队列
    const messageQueueEnabled =
      useFeatureFlagStore.getState().flags.message_queue;
    if (
      messageQueueEnabled &&
      get().messageQueue.some((q) => !q.sessionId || q.sessionId === sessionId)
    ) {
      get()
        .dequeueAndSend(sessionId)
        .catch((e) =>
          handleClientError(
            e,
            { module: "stores:chat:message", action: "stopMessage:dequeue" },
            "warn",
          ),
        );
    }
  }
}

/**
 * #2684：切换会话时**解除前端订阅**（不视为用户停止）。
 *
 * 中止本地 SSE 读取但：
 * - 不保存 abort checkpoint（用户没有停止本轮）；
 * - 不消费消息队列（队列属于原会话，切换不应顺带发送）；
 * - 后端收到连接关闭后经 `clientDisconnectGraceMs` 进入后台继续，切回时由
 *   `attachSessionStream` 自动接入追平（见 sessionSlice 切换后检查）。
 */
export function detachStreamImpl(
  set: MessageSet,
  get: MessageGet,
  sessionId?: string,
): void {
  const state = get();
  const sid =
    sessionId ||
    state.messages[0]?.session_id ||
    state.activeStreamSessionId ||
    "";
  if (!sid) return;
  // 挂起流已不在本地读端消费，保持挂起等待后续接入/恢复（与既有 stopAndFlush 语义一致）
  if (state.pausedStreams[sid]) return;
  const controller = state.streamControllers[sid];
  if (!controller) return;
  markStreamDetached(controller);
  controller.abort();
  const nextControllers = removeStreamController(
    state.streamControllers,
    sid,
    controller,
  );
  const uiCurrent = isCurrentUiSession(get, sid);
  set({
    isStreaming: Object.keys(nextControllers).length > 0,
    streamControllers: nextControllers,
    ...(uiCurrent
      ? {
          isSending: false,
          isInputBlocked: false,
          streamingStatus: "",
          executionPhase: null,
        }
      : {}),
    ...(state.activeStreamSessionId === sid
      ? { activeStreamSessionId: null }
      : {}),
  });
  // 解除本地订阅：per-session runtime 桶同步收口（服务端控制流仍保持 streaming=true）
  useSessionRuntimeStore.getState().patchRuntime(sid, {
    isStreaming: false,
    isSending: false,
    streamingStatus: "",
    executionPhase: null,
  });
  logger.info("detachStream: 切换会话解除本地订阅（后端可后台继续/attach 追平）", {
    sessionId: sid,
  });
}

/**
 * 立即 flush 待保存的 blocks（用于切换会话前）
 * 避免防抖窗口内的 blocks 丢失导致下次进入历史时出现块割裂
 */
export async function flushPendingSavesImpl(
  _set: MessageSet,
  _get: MessageGet,
): Promise<void> {
  if (getHasPendingSave()) {
    // 超时保护：最多等待 3 秒，防止 HTTP 挂起阻塞会话切换（方案 C）
    const timeout = new Promise<void>((_, reject) =>
      setTimeout(
        () => reject(new Error(i18n.t("chat.flushPendingSavesTimeout"))),
        3000,
      ),
    );
    await Promise.race([flushSaveBlocks(), timeout]).catch((err) => {
      handleClientError(
        err,
        { module: "stores:chat:message", action: "flushPendingSaves" },
        "warn",
      );
    });
  }
}

/**
 * 删除单条消息（乐观更新 + 失败回滚）
 */
export async function deleteMessageImpl(
  set: MessageSet,
  get: MessageGet,
  messageId: string,
): Promise<void> {
  const { messages, isStreaming } = get();

  if (isStreaming) {
    logger.warn("deleteMessage: 流式输出中，忽略删除请求");
    return;
  }

  const targetMsg = messages.find((m) => m.id === messageId);
  if (!targetMsg || targetMsg.role !== "user") {
    logger.warn("deleteMessage: 目标消息不存在或非用户消息");
    return;
  }

  const sessionId = targetMsg.session_id;
  if (!sessionId) {
    logger.warn("deleteMessage: 消息缺少 session_id");
    return;
  }

  // 快照用于失败回滚
  const prev = [...messages];
  const optimistic = messages.filter((m) => m.id !== messageId);
  const scope = createClientScope(sessionId);
  set({ messages: optimistic });

  try {
    await sessionService.deleteMessage(sessionId, messageId);
  } catch (err) {
    handleClientError(
      err,
      { module: "stores:chat:message", action: "deleteMessage" },
      "warn",
    );
    // F8（SESS-28，2026-12-20）：失败回滚必须带会话守卫 —— 慢请求在途切会话时
    // 不得把旧会话整表写回当前消息区。仅当消息区仍是本次乐观更新结果时回滚。
    if (get().messages === optimistic) {
      const committed = guardedCommit(scope, get, () =>
        set({ messages: prev }),
      );
      if (!committed) {
        logger.warn("deleteMessage:失败时会话作用域已变化，跳过旧快照回滚", {
          sessionId,
        });
      }
    } else {
      logger.warn("deleteMessage:失败时会话/消息区已变化，跳过旧快照回滚", {
        sessionId,
      });
    }
    throw err;
  }
}

/**
 * 回退到指定消息之前（截断此处及之后所有消息）
 */
export async function rollbackToMessageImpl(
  set: MessageSet,
  get: MessageGet,
  messageId: string,
) {
  const { messages, isStreaming } = get();

  if (isStreaming) {
    logger.warn("rollbackToMessage: 流式输出中，忽略回退请求");
    return { messages: [], remainingRollbacks: -1 };
  }

  const index = messages.findIndex((m) => m.id === messageId);
  if (index === -1 || messages[index].role !== "user") {
    logger.warn("rollbackToMessage: 目标消息不存在或非用户消息");
    return { messages: [], remainingRollbacks: -1 };
  }

  const sessionId = messages[index].session_id;
  if (!sessionId) {
    logger.warn("rollbackToMessage: 消息缺少 session_id");
    return { messages: [], remainingRollbacks: -1 };
  }

  // 快照用于失败回滚 + 撤销
  const prev = [...messages];
  const optimistic = messages.slice(0, index);
  const scope = createClientScope(sessionId);
  set({ messages: optimistic, rollbackSnapshot: prev });

  try {
    const res = await sessionService.truncateMessages(sessionId, messageId);
    return {
      messages: res.messages,
      remainingRollbacks: res.remainingRollbacks,
      undoResults: res.undoResults,
    };
  } catch (err) {
    handleClientError(
      err,
      { module: "stores:chat:message", action: "rollbackToMessage" },
      "warn",
    );
    // F8（SESS-28）：仅当消息区与回滚快照仍是本次操作留下的状态才回滚
    // （切会话/清空/新操作已替换消息区时不得用旧会话快照覆盖）。
    if (get().messages === optimistic && get().rollbackSnapshot === prev) {
      const committed = guardedCommit(scope, get, () =>
        set({ messages: prev, rollbackSnapshot: null }),
      );
      if (!committed) {
        logger.warn(
          "rollbackToMessage:失败时会话作用域已变化，跳过旧快照回滚",
          { sessionId },
        );
      }
    } else {
      logger.warn("rollbackToMessage:失败时会话/消息区已变化，跳过旧快照回滚", {
        sessionId,
      });
    }
    throw err;
  }
}

/**
 * 撤销最近一次回退（恢复快照中的消息）
 */
export function restoreRollbackImpl(set: MessageSet, get: MessageGet): void {
  const snapshot = get().rollbackSnapshot;
  if (!snapshot) return;
  set({ messages: snapshot, rollbackSnapshot: null });
}

/**
 * P2-6: 检查是否有可恢复的中止检查点
 * 如果存在 abortRecovery 检查点，设置 recoverySessionId 以触发 UI 提示
 * @returns true 如果有待恢复的检查点（调用方应停止发送并等待用户确认）
 */
export async function checkAbortRecoveryImpl(
  set: MessageSet,
  _get: MessageGet,
  sessionId: string,
): Promise<boolean> {
  // P1-16：检查点探测在途期间切换会话/清空 ⇒ 旧探测结果不得给新会话挂恢复提示
  const scope = createClientScope(sessionId);
  try {
    // W6 收尾（2026-08-31）：改走统一 http 客户端（Tauri 下 Rust 代理注入密钥）
    const { http } = await import("../../services/httpClient");
    const res = await http.get<{ metadata?: { abortRecovery?: boolean } }>(
      `/v1/sessions/${sessionId}/checkpoints/latest`,
    );
    if (!res.ok) return false;
    if (!isScopeCurrent(scope, _get())) return false;
    if (res.data?.metadata?.abortRecovery) {
      set({ recoverySessionId: sessionId });
      return true;
    }
  } catch {
    // 检查点查询失败静默处理
  }
  return false;
}

/** P2-6: 关闭恢复提示并清理 abortRecovery 标记 */
export function dismissRecoveryImpl(set: MessageSet, get: MessageGet): void {
  const sid = get().recoverySessionId;
  set({ recoverySessionId: null });
  if (sid) {
    // W6 收尾（2026-08-31）：改走统一 http 客户端（Tauri 下 Rust 代理注入密钥）
    import("../../services/httpClient")
      .then(async ({ http }) => {
        await http
          .delete(`/v1/sessions/${sid}/checkpoints/latest`)
          .catch(() => {});
      })
      .catch(() => {
        /* httpClient 动态加载失败，静默忽略 */
      });
  }
}

/** P2-6: 用户确认恢复 — 关闭提示，允许下一条消息通过 */
export function resumeRecoveryImpl(
  set: MessageSet,
  _get: MessageGet,
  _sessionId: string,
): void {
  set({ recoverySessionId: null });
  // 不清除后端检查点 — resume 端点需要它来恢复生成器状态
}

/**
 * 只读接入本会话正在后台运行的这一轮（2026-11-18，Spec `.trae/specs/stream-attach.md` §6）。
 *
 * **设计取舍（实现唯一性）**：不在本地另建一套渲染管线。attach 只把状态类 chunk
 * （`status` / `execution_phase`）写进既有 store 字段；正文渲染仍以**服务端落盘**
 * 为唯一来源 —— 接入结束（或失败）时拉一次消息做增量刷新。
 *
 * 与发送路径的边界：不发送消息、不动 `isSending`/输入区；只登记 `streamControllers`
 * 与 `isStreaming`，使「停止」按钮与运行态标识继续按既有语义工作。
 */
export async function attachStreamImpl(
  set: MessageSet,
  get: MessageGet,
  sessionId: string,
): Promise<void> {
  const sid = sessionId;
  if (!sid) return;
  const scope = createClientScope(sid);
  if (get().streamControllers[sid] || get().pausedStreams[sid]) {
    logger.debug("attachStream: 本会话已有本地流/挂起流，跳过接入", {
      sessionId: sid,
    });
    return;
  }

  const controller = new AbortController();
  const uiAtAttachStart = isCurrentUiSession(get, sid);
  set({
    isStreaming: true,
    ...(uiAtAttachStart ? { error: null, errorCode: null } : {}),
    streamControllers: { ...get().streamControllers, [sid]: controller },
    activeStreamSessionId: sid,
  });
  useSessionRuntimeStore.getState().patchRuntime(sid, {
    isStreaming: true,
    ...(uiAtAttachStart ? { error: null, errorCode: null } : {}),
  });

  // #2770：attach 回放 text/thinking/tool_call/tool_completed/done 等实时 chunk 时，
  // 复用事件聚合器增量派生 assistant 消息，避免切回运行中会话后界面假死到本轮结束。
  const initialMessages = get().messages ?? [];
  const lastMessage = initialMessages[initialMessages.length - 1];
  const attachAssistantId =
    lastMessage?.role === "assistant" && lastMessage.session_id === sid
      ? lastMessage.id
      : crypto.randomUUID();
  const attachAggregator = new EventBasedStreamAggregator();
  await attachAggregator.init([], sid, {
    assistantMessageId: attachAssistantId,
  });
  type ReplayChunk = Parameters<EventBasedStreamAggregator["appendChunk"]>[0];
  const applyReplayBatch = (batch: ReplayChunk[]): void => {
    if (batch.length === 0) return;
    if (!isCurrentUiSession(get, sid)) return;
    for (const chunk of batch) attachAggregator.appendChunk(chunk);
    if (!isScopeCurrent(scope, get())) return;
    const derived = attachAggregator.deriveMessages();
    const derivedAssistant = [...derived]
      .reverse()
      .find((m) => m.id === attachAssistantId);
    if (!derivedAssistant) return;
    const nextMessage = {
      ...derivedAssistant,
      id: attachAssistantId,
      session_id: sid,
    };
    const current = get().messages ?? [];
    if (current.some((m) => m.id === attachAssistantId)) {
      set({
        messages: current.map((m) =>
          m.id === attachAssistantId ? { ...m, ...nextMessage } : m,
        ),
      });
    } else {
      set({ messages: [...current, nextMessage] });
    }
  };
  // #2785：高频回放按 16ms 批次更新 messages，首帧立即 flush 保持增量可见性；
  // error/done/早退前 flushNow，finally dispose 清理定时器。
  const replayBatcher = new ReplayUpdateBatcher<ReplayChunk>(applyReplayBatch);
  let firstReplayFlushed = false;

  let failure: string | null = null;
  let attachFromSeq: number | undefined;
  let attachRunId: string | undefined;
  let attachLastSeq: number | undefined;
  let retriedCursorGap = false;
  let reconnectAttempt = 0;
  const MAX_ATTACH_RECONNECTS = 4;
  try {
    for (;;) {
      let retryAfterCursorGap: { fromSeq: number; runId?: string } | null =
        null;
      let transportInterrupted = false;
      for await (const chunk of chatService.attachStream(sid, {
        signal: controller.signal,
        ...(attachFromSeq !== undefined ? { fromSeq: attachFromSeq } : {}),
        ...(attachRunId ? { runId: attachRunId } : {}),
      })) {
        const uiActive = isCurrentUiSession(get, sid);
        if (chunk.type === "attach_meta") {
          if (chunk.runId) attachRunId = chunk.runId;
          if (typeof chunk.lastSeq === "number") attachLastSeq = chunk.lastSeq;
          continue;
        }
        if (chunk.type === "attach_end") {
          replayBatcher.flushNow();
          if (chunk.runId) attachRunId = chunk.runId;
          if (typeof chunk.lastSeq === "number") attachLastSeq = chunk.lastSeq;
          if (chunk.attachStatus === "error") {
            failure = "STREAM_RUN_FAILED";
            if (uiActive) {
              set({
                error: i18n.t("chat.streamRunFailed"),
                errorCode: "STREAM_RUN_FAILED",
              });
            }
          } else if (chunk.attachStatus === "aborted") {
            failure = "STREAM_RUN_ABORTED";
            if (uiActive) {
              set({
                error: i18n.t("chat.streamRunAborted"),
                errorCode: "STREAM_RUN_ABORTED",
              });
            }
          }
          continue;
        }
        if (typeof chunk.attachSeq === "number") {
          attachLastSeq = chunk.attachSeq;
          attachFromSeq = chunk.attachSeq + 1;
        }
        if (chunk.type === "status" && chunk.content) {
          if (uiActive) set({ streamingStatus: chunk.content });
        } else if (chunk.type === "execution_phase" && chunk.executionPhase) {
          if (uiActive) {
            const ep = chunk.executionPhase;
            set({
              executionPhase: {
                phase: ep.phase as
                  | "analyzing"
                  | "designing"
                  | "implementing"
                  | "verifying"
                  | "presenting"
                  | null,
                progress: ep.progress,
                description: ep.description,
              },
            });
          }
        } else if (chunk.type === "error") {
          replayBatcher.flushNow();
          const meta = chunk._meta ?? {};
          const nextSeq = meta.nextSeq;
          const errorCode = chunk.errorCode ?? "UNKNOWN";
          // 2026-12-21（session_mxwgk0nxb19b04f959）：长工具循环帧数超过 attach
          // 环形缓冲（ATTACH_MAX_FRAMES=4000）后，默认 from_seq=0 必得 409
          // cursor_gap。首次 cursor_gap 改用服务端返回的 nextSeq 从**当前最新位置**
          // 接入（不回放已淘汰旧帧，避免拼接不连续历史），只重试一次。
          if (
            !retriedCursorGap &&
            errorCode === "ATTACH_CURSOR_GAP" &&
            typeof nextSeq === "number"
          ) {
            retriedCursorGap = true;
            retryAfterCursorGap = {
              fromSeq: nextSeq,
              ...(typeof meta.runId === "string" ? { runId: meta.runId } : {}),
            };
            break;
          }
          if (
            errorCode === "ATTACH_TRANSPORT_INTERRUPTED" ||
            errorCode === "TIMEOUT"
          ) {
            transportInterrupted = true;
            break;
          }
          failure = errorCode;
          if (uiActive) {
            set({ error: chunk.content, errorCode: chunk.errorCode ?? null });
          }
        } else {
          // #2770：text / thinking / tool_call / tool_completed / done 等实时回放帧
          replayBatcher.push(chunk);
          if (!firstReplayFlushed) {
            firstReplayFlushed = true;
            replayBatcher.flushNow();
          }
        }
      }
      replayBatcher.flushNow();
      if (retryAfterCursorGap) {
        attachFromSeq = retryAfterCursorGap.fromSeq;
        attachRunId = retryAfterCursorGap.runId;
        continue;
      }
      if (transportInterrupted) {
        if (controller.signal.aborted) break;
        let runtime:
          | Awaited<ReturnType<typeof getSessionRuntimeStatus>>
          | null = null;
        try {
          runtime = await getSessionRuntimeStatus(sid);
        } catch {
          // @ignore-catch — 运行态探测失败按不可续传处理，最终由 getMessages 对账
        }
        if (!runtime || !runtime.attachable) {
          if (runtime?.terminalStatus === "error") {
            failure = "STREAM_RUN_FAILED";
            if (isCurrentUiSession(get, sid)) {
              set({
                error: i18n.t("chat.streamRunFailed"),
                errorCode: "STREAM_RUN_FAILED",
              });
            }
          } else if (runtime?.terminalStatus === "aborted") {
            failure = "STREAM_RUN_ABORTED";
            if (isCurrentUiSession(get, sid)) {
              set({
                error: i18n.t("chat.streamRunAborted"),
                errorCode: "STREAM_RUN_ABORTED",
              });
            }
          }
          break;
        }
        if (
          runtime.ended ||
          (attachRunId && runtime.runId && runtime.runId !== attachRunId)
        ) {
          break;
        }
        if (runtime.runId && !attachRunId) attachRunId = runtime.runId;
        reconnectAttempt += 1;
        if (reconnectAttempt > MAX_ATTACH_RECONNECTS) {
          failure = "ATTACH_TRANSPORT_INTERRUPTED";
          if (isCurrentUiSession(get, sid)) {
            set({
              error: i18n.t("chat.attachTransportInterrupted"),
              errorCode: "ATTACH_TRANSPORT_INTERRUPTED",
            });
          }
          break;
        }
        logger.info("attachStream: 传输中断，按游标续传", {
          sessionId: sid,
          attempt: reconnectAttempt,
          fromSeq: attachFromSeq,
          runId: attachRunId,
          lastSeq: attachLastSeq,
        });
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(250 * 2 ** (reconnectAttempt - 1), 2000)),
        );
        if (controller.signal.aborted) break;
        continue;
      }
      break;
    }
  } catch (e) {
    if (!(e instanceof DOMException && e.name === "AbortError")) {
      handleClientError(e, {
        module: "stores:chat:message",
        action: "attachStream",
      });
    }
  } finally {
    replayBatcher.flushNow();
    replayBatcher.dispose();
    const nextControllers = removeStreamController(
      get().streamControllers,
      sid,
      controller,
    );
    const uiActiveOnFinally = isCurrentUiSession(get, sid);
    set({
      isStreaming: Object.keys(nextControllers).length > 0,
      ...(uiActiveOnFinally
        ? { streamingStatus: "", executionPhase: null }
        : {}),
      streamControllers: nextControllers,
      ...(get().activeStreamSessionId === sid &&
      nextControllers[sid] === undefined
        ? { activeStreamSessionId: null }
        : {}),
    });
    useSessionRuntimeStore.getState().patchRuntime(sid, {
      isStreaming: nextControllers[sid] !== undefined,
      streamingStatus: "",
      executionPhase: null,
    });

    // #2881：仅当前 UI 会话刷新，且只拉最近一页（不再无参数全量 getMessages）
    if (uiActiveOnFinally) {
      try {
        const msgs = await sessionService.getMessages(sid, {
          limit: MESSAGE_PAGE_LIMIT,
          maxVisible: MESSAGE_PAGE_VISIBLE,
        });
        guardedCommit(scope, get, () => get().mergeRefreshedMessages(msgs));
      } catch (e) {
        handleClientError(
          e,
          { module: "stores:chat:message", action: "attachStream:refresh" },
          "warn",
        );
      }
    }
    logger.info("attachStream: 接入结束", { sessionId: sid, failure });
  }
}

/**
 * KB-LONG-SESSION（2026-08-29）：长会话分页——加载更早历史消息。
 * 首次载入会话时 limit=MESSAGE_PAGE_LIMIT（超过才分页，小会话等效全量）；
 * hasOlder=true 时用户点"加载更早消息"触发：before=**后端分页边界** `oldestSeq`，
 * 后端返回更早 limit 条 → 拼接到消息列表头部。
 *
 * 2026-09-20：由 100 调整为 **30** —— 首屏响应体是长会话打开体验的主成本
 * （实测该长会话 100 条 = 380KB、全量 192 条 = 742KB），取 30 条可显著压缩首屏；
 * 代价是更长的会话需要多次"加载更早"，属有意的取舍。改此一处即两条加载路径同步生效。
 */
export const MESSAGE_PAGE_LIMIT = 30;

/**
 * #27（2026-10-30）：首屏/翻页的**可见条目预算**（非 `tool` 消息条数）。
 *
 * 背景：真机会话 `session_mvquoj3z9ce98e6845` 的 `limit=30` 返回 30 条，其中 27 条是工具
 * 记录（前端折叠进 assistant 的工具块、不占可见空间）⇒ 首屏只看到 1 条对话。
 * 现按"可见条目"切页：`limit` 退化为**行数硬上限**（后端取 `max(limit, maxVisible*6)`）。
 */
export const MESSAGE_PAGE_VISIBLE = 10;

export async function loadOlderMessagesImpl(
  set: MessageSet,
  get: MessageGet,
): Promise<void> {
  const state = get();
  if (state.loadingOlder || !state.hasOlder) return;
  let sessionId: string | undefined =
    state.messages[0]?.session_id ??
    (state as typeof state & { currentSessionId?: string | null })
      .currentSessionId ??
    state.activeStreamSessionId ??
    undefined;
  if (!sessionId) {
    try {
      const { useRootStore } = await import("@/stores/root-store");
      sessionId = useRootStore.getState().currentSessionId ?? undefined;
    } catch {
      // @ignore-catch — 根 store 不可用时保持缺失，下方给出 warn 返回
    }
  }
  // U-05/U-06-10：流式进行中不前插历史 —— 与流式写入/滚动争用会产生顺序抖动
  if (state.isStreaming) {
    logger.warn("[loadOlderMessages] 流式进行中，跳过加载更早消息", {
      sessionId: sessionId ?? null,
    });
    return;
  }
  // 游标必须取**后端分页边界**（oldestSeq），不能用 `store.messages[0].lastEventSeq` ——
  // store 列表经过 tool 结果吸收（进 assistant 的 blocks）与连续 assistant 合并后，
  // 首条已不是后端第一页的首条（实测游标偏后 ⇒ 请求回来的"更早一页"与当前页重叠
  // 且 hasMore 恒为 true，更早历史永远取不到）。
  const before = state.oldestSeq;
  const cursor = state.nextCursor ?? undefined;
  // P1-6b（2026-09-27 真机取证）：游标缺失时原实现**静默 return** ⇒ 用户点"加载更早消息"
  // 毫无反应（无日志、无提示），是"按钮点了没反应"的直接成因。此处补 warn 日志，
  // 并由 UI 依据 `oldestSeq == null` 显示不可用态与原因（见 ChatMessageList）。
  if (!sessionId || (before == null && !cursor)) {
    logger.warn("[loadOlderMessages] 分页游标缺失，跳过加载", {
      sessionId: sessionId ?? null,
      hasOlder: state.hasOlder,
      oldestSeq: state.oldestSeq,
      nextCursor: state.nextCursor,
      loadedCount: state.messages.length,
    });
    return;
  }

  set({ loadingOlder: true });
  const scope = createClientScope(sessionId);
  try {
    const {
      messages: older,
      hasMore,
      nextCursor,
      projectionRevision,
    } = await sessionService.loadConversation(sessionId, {
      limit: MESSAGE_PAGE_LIMIT,
      ...(cursor !== undefined ? { cursor } : { before: before as number }),
      // #27：翻页同样按可见条目预算（工具记录不占预算）
      maxVisible: MESSAGE_PAGE_VISIBLE,
    });
    if (
      state.projectionRevision != null &&
      projectionRevision != null &&
      projectionRevision !== state.projectionRevision
    ) {
      // 追加新 turn 会改变服务端 revision，但稳定 cursor 已绑定历史边界；
      // 只要 cursor 请求成功，本页仍然有效，接受并推进 revision，不能永久阻塞"加载更早"。
      logger.debug("[loadOlderMessages] projectionRevision 已推进，接受 cursor 有效页", {
        sessionId,
        previous: state.projectionRevision,
        current: projectionRevision,
      });
    }
    // P0-5（SESS-05，2026-12-20）/ P3-1：请求在途期间切换了会话或同会话 epoch 推进
    // ⇒ 丢弃旧会话的「更早一页」，不得拼进当前消息区/覆盖游标或清理新请求的 loading 态。
    const committed = guardedCommit(scope, get, () => {
      if (older.length > 0) {
        // U-05（2026-10-19）：复用 `setMessagesImpl` 的整表归一化（tool 结果回填 /
        // 连续 assistant 合并 / 块归一化 / 稳定排序 / id 去重），再把分页状态写回。
        // 原实现只按 id 去重后前插 ⇒ 旧页保持“多条 assistant 气泡 + 裸 tool 消息”形态，
        // 与最新页（已合并）不一致，表现为“加载更早后回复割裂”。
        setMessagesImpl(set, get, [...older, ...get().messages]);
        set({
          hasOlder: hasMore,
          // 新游标 = 更早那一页的首条（后端分页边界），而非拼接后列表的首条
          // 2026-11-18（H1）：优先首事件 seq（与后端排序/过滤同源）
          oldestSeq:
            older[0]?.firstEventSeq ??
            older[0]?.lastEventSeq ??
            state.oldestSeq,
          nextCursor: nextCursor ?? null,
          projectionRevision:
            projectionRevision ?? state.projectionRevision ?? null,
          loadingOlder: false,
        });
      } else {
        set({
          hasOlder: false,
          oldestSeq: null,
          nextCursor: null,
          loadingOlder: false,
        });
      }
    });
    if (!committed) {
      const currentSessionId = get().messages[0]?.session_id ?? null;
      logger.info("[loadOlderMessages] 会话作用域已变化，丢弃旧的更早历史页", {
        sessionId,
        currentSessionId,
      });
      // 切到其它会话：旧请求不应遗留 loading；同会话 epoch 推进则保留新一代请求的 loading
      if (currentSessionId !== sessionId) {
        set({ loadingOlder: false });
      }
    }
  } catch (e) {
    handleClientError(
      e,
      { module: "stores:chat:message", action: "loadOlderMessages" },
      "warn",
    );
    if ((get().messages[0]?.session_id ?? null) !== sessionId) {
      set({ loadingOlder: false });
    } else {
      guardedCommit(scope, get, () => set({ loadingOlder: false }));
    }
  }
}
