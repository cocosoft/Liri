/**
 * Chat Message Slice — sendMessage 实现
 *
 * 从 chat-message.slice.ts 拆出（R04-001 文件行数限制治理）。
 * sendMessage：非流式发送路径（写前持久化 + outbox 补发 + 自动重命名）。
 */
import type { Message } from "@/types";
import {
  chatService,
  enqueueOutbox,
  clearOutboxForSession,
  isSessionGoneError,
} from "@/services/chatService";
import { useFeatureFlagStore } from "@/stores/featureFlags";
import { ChronologicalBlockBuilder } from "./chat-toolcall.slice";
import { staleSessionCache } from "./chat-history.slice";
import { handleClientError } from "@/utils/handleError";
import { createLogger } from "@/utils/logger";
import { toastWarning } from "@/stores/toastStore";
import i18n from "@/i18n";
import type { MessageSet, MessageGet } from "./chat-message.types";
import {
  createClientScope,
  guardedCommit,
  isScopeCurrent,
} from "./sessionScope";

const logger = createLogger("stores:chat:message");

/**
 * 客户端兜底错误码解析（CS02：用结构化字段，不做字符串匹配业务语义）。
 *
 * 优先采用后端透出的**业务码**（`fetchJSON` 已把 `error.code` 挂到抛出的 Error 上，
 * 如 `DAILY_BUDGET_EXCEEDED`）；仅当缺失时才按网络语义兜底。
 *
 * 根因（Spec `daily-budget-over-limit-ux.md` §10-4 端到端保真）：此前 catch 无条件写
 * `BACKEND_UNREACHABLE`/`UNKNOWN`，会把真实业务码覆盖掉 ⇒ 非流式路径（office/文档生成
 * 走 `sendMessage`）撞限也走红色异常条、拿不到限额卡片。
 */
export function resolveClientErrorCode(error: unknown): string {
  const code = (error as { errorCode?: unknown } | null)?.errorCode;
  if (typeof code === "string" && code) return code;
  if (
    error instanceof Error &&
    (error.message.includes("fetch") || error.message.includes("connect"))
  ) {
    return "BACKEND_UNREACHABLE";
  }
  return "UNKNOWN";
}

/**
 * sendMessage：非流式发送（同步等待响应，多用于离线/测试路径）
 * 写前持久化：发送前先落盘用户消息，失败进 outbox，网络恢复后自动补发。
 */
export async function sendMessageImpl(
  set: MessageSet,
  get: MessageGet,
  content: string,
  sessionId?: string,
  images?: import("@/types").AttachedImage[],
): Promise<void> {
  // P2-6: 检查是否有可恢复的中止检查点
  const state = get();
  const currentSid = sessionId ?? state.messages[0]?.session_id ?? "";
  // 显式指定与会话不同的目标会话（如办公助手独立会话）或消息区为空时，
  // 该请求不绑定当前消息区作用域，避免恢复检查与响应写入被误判为“已切换会话”
  const displayedSid = state.messages[0]?.session_id ?? null;
  const detachedSession = Boolean(sessionId) && displayedSid !== sessionId;
  const scope =
    currentSid && !detachedSession ? createClientScope(currentSid) : null;
  const releaseSendingIfIdle = () => {
    if (!get().isStreaming) {
      set({ isSending: false, isInputBlocked: false });
    }
  };
  const commit = (fn: () => void): boolean => {
    if (!scope) {
      fn();
      return true;
    }
    return guardedCommit(scope, get, fn);
  };
  if (currentSid) {
    const hasRecovery = await get().checkAbortRecovery(currentSid);
    if (hasRecovery) {
      return; // 等待用户确认恢复或拒绝
    }
    if (scope && !isScopeCurrent(scope, get())) {
      logger.warn("sendMessage: 恢复检查完成时会话作用域已变化，放弃旧请求", {
        sessionId: currentSid,
      });
      return;
    }
  }

  // 阶段2：该会话存在挂起流 —— 拦截发送（需先"立即恢复"或"放弃本次回复"）
  if (currentSid && get().pausedStreams[currentSid]) {
    // F2（SESS-22）：与 streamMessage 同口径 —— 给出用户可见反馈，不静默丢弃
    const pausedMsg = i18n.t("chat.error.pausedWaiting");
    logger.warn("sendMessage: 会话存在挂起流，拦截发送", {
      sessionId: currentSid,
    });
    set({ error: pausedMsg, errorCode: "PAUSED_STREAM" });
    toastWarning(pausedMsg);
    return;
  }

  // 消息排队模式：流式输出中不阻塞，加入队列
  const messageQueueEnabled =
    useFeatureFlagStore.getState().flags.message_queue;
  if (messageQueueEnabled && get().isStreaming) {
    get().enqueueMessage(content, sessionId, { images });
    return;
  }

  // 标记当前 session 缓存为 stale（发送新消息后缓存将过期）
  if (currentSid) staleSessionCache(currentSid);

  set({
    isSending: true,
    isInputBlocked: !messageQueueEnabled,
    error: null,
    errorCode: null,
    // BUG-11 修复（2026-08-23）：发送新消息时清除 hasPendingQuestion——
    // 覆盖"用户没点问题卡片、直接输入文字回答"的场景，避免等待态残留。
    ...(currentSid
      ? {
          hasPendingQuestion: {
            ...get().hasPendingQuestion,
            [currentSid]: false,
          },
        }
      : {}),
  });

  const pendingReplyId = get().pendingReplyToId;
  const userMessage: Message = {
    id: crypto.randomUUID(),
    role: "user",
    content,
    timestamp: Date.now(),
    session_id: sessionId || "default",
    replyToId: pendingReplyId || undefined,
  };
  // 使用后清除
  if (pendingReplyId) {
    set({ pendingReplyToId: null });
  }

  set({ messages: [...get().messages, userMessage] });

  // 根因 B：写前持久化 — 发送前先落盘用户消息（防断网丢失）
  // 成功 → 后端按 messageId 幂等去重；失败 → 进 outbox，网络恢复后自动补发
  let writeAheadOk = false;
  let outboxed = false;
  try {
    await chatService.addMessage(userMessage.session_id, userMessage);
    writeAheadOk = true;
  } catch (e) {
    if (isSessionGoneError(e)) {
      // TB-14（2026-09-24）：会话已被外部进程删除（后端 404）⇒ 入 outbox 只会制造
      // 永不投递的条目（并误导用户"网络恢复后自动补发"）。放弃落盘并留痕。
      logger.warn("写前落盘失败：会话已不存在(404)，不入 outbox", {
        sessionId: userMessage.session_id,
        messageId: userMessage.id,
      });
    } else {
      // 落盘失败（断网/后端不可达）→ 暂存 outbox，不阻塞发送流程
      outboxed = true;
      enqueueOutbox(userMessage, userMessage.session_id);
    }
  }

  try {
    const response = await chatService.sendMessage(content, sessionId, images, {
      messageId: writeAheadOk ? userMessage.id : undefined,
    });
    // 发送成功 → 后端已持久化该轮用户消息，清除该会话待补发消息（避免重复补发）
    if (outboxed) clearOutboxForSession(userMessage.session_id);

    // 检测非流式路径的待处理交互
    if (
      (response as Message & { pendingInteraction?: unknown })
        .pendingInteraction
    ) {
      const pi = (
        response as Message & {
          pendingInteraction: import("../../services/chatService").QuestionData;
        }
      ).pendingInteraction;
      const builder = new ChronologicalBlockBuilder();
      builder.addQuestion(pi);
      const blocks = builder.getBlocks();
      const questionMessage: Message = {
        id: response.id,
        role: "assistant",
        content: "",
        timestamp: Date.now(),
        session_id: sessionId || "default",
        blocks,
      };
      const committedQuestion = commit(() =>
        set({
          messages: [...get().messages, questionMessage],
          isSending: false,
          isInputBlocked: false,
        }),
      );
      if (!committedQuestion) {
        releaseSendingIfIdle();
        logger.warn("sendMessage: 会话作用域已变化，丢弃旧会话问题消息", {
          sessionId: userMessage.session_id,
        });
      }
      return;
    }

    // 先重置 isSending/isInputBlocked，UI 立刻响应；
    // 请求在途切换会话/推进 epoch ⇒ 旧会话响应不写入新会话消息区
    const committedResponse = commit(() =>
      set({
        messages: [...get().messages, response],
        isSending: false,
        isInputBlocked: false,
      }),
    );
    if (!committedResponse) {
      releaseSendingIfIdle();
      logger.warn("sendMessage: 会话作用域已变化，丢弃旧会话响应写入", {
        sessionId: userMessage.session_id,
      });
    }

    // 非流式路径也持久化 blocks，避免下次全量加载时重建丢失结构
    const assistantMsg = response as Message;
    // P7: 非流式路径 blocks 重建 — 若后端返回 content 但无 blocks，构建 fallback text block
    if (
      assistantMsg.role === "assistant" &&
      !assistantMsg.blocks?.length &&
      assistantMsg.content
    ) {
      assistantMsg.blocks = [
        {
          id: `fallback-${assistantMsg.id}`,
          type: "text" as const,
          content: assistantMsg.content,
        },
      ];
    }
    if (assistantMsg.role === "assistant" && assistantMsg.blocks?.length) {
      chatService
        .updateMessageBlocks(
          sessionId || "default",
          assistantMsg.id,
          assistantMsg.blocks as unknown as Array<Record<string, unknown>>,
        )
        .catch((err) =>
          handleClientError(
            err,
            {
              module: "stores:chat:message",
              action: "sendMessage:saveBlocks",
            },
            "warn",
          ),
        );
    }

    // 自动重命名由后端 autoGenerateTitle 唯一负责（P1-4 消除双责任方竞态），
    // 前端仅响应 session:renamed SSE 刷新标题（P2-4）。
  } catch (error) {
    handleClientError(
      error,
      { module: "stores:chat:message", action: "sendMessage" },
      "warn",
    );
    const committedError = commit(() =>
      set({
        error: String(error),
        errorCode: resolveClientErrorCode(error),
        isSending: false,
        isInputBlocked: false,
      }),
    );
    if (!committedError) {
      releaseSendingIfIdle();
      logger.warn("sendMessage: 会话作用域已变化，丢弃旧会话错误写入", {
        sessionId: userMessage.session_id,
      });
    }
  }
}
