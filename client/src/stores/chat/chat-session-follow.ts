/**
 * 主聊天窗口会话 Follow 桥接。
 *
 * 仅作为“外部事件到达 → 非流式时刷新当前会话消息”的触发器；不翻译事件、
 * 不持有第二套消息事实源。流式进行中只让 Follow 游标前进，不打断本地流。
 */
import type { LiriEvent } from "@/types";
import { createLogger } from "@/utils/logger";
import { handleClientError } from "@/utils/handleError";
import {
  followSessionEvents,
  type SessionFollowHandle,
} from "@/services/sessionFollowService";

const logger = createLogger("stores:chat:sessionFollow");

export interface ChatSessionFollowBridgeOptions {
  sessionId: string;
  initialCursorSeq: number;
  isStreaming: () => boolean;
  refreshMessages: () => Promise<void>;
  debounceMs?: number;
  /** 测试可注入；默认使用真实 sessionFollowService.followSessionEvents */
  subscribe?: typeof followSessionEvents;
}

export interface ChatSessionFollowBridgeHandle {
  stop: () => void;
  getCursorSeq: () => number;
}

export function startChatSessionFollow(
  options: ChatSessionFollowBridgeOptions,
): ChatSessionFollowBridgeHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const debounceMs = options.debounceMs ?? 150;

  const scheduleRefresh = (): void => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped || options.isStreaming()) return;
      void options.refreshMessages().catch((err: unknown) => {
        handleClientError(
          err,
          {
            module: "stores:chat:sessionFollow",
            action: "refreshMessages",
          },
          "warn",
        );
      });
    }, debounceMs);
  };

  const handleEvent = (event: LiriEvent): void => {
    if (event.seq <= 0) return;
    if (options.isStreaming()) return;
    scheduleRefresh();
  };

  const onResync = (): void => {
    if (options.isStreaming()) return;
    scheduleRefresh();
  };

  const onError = (err: unknown): void => {
    logger.warn("主聊天 Follow 事件订阅异常", {
      sessionId: options.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  };

  const subscribe = options.subscribe ?? followSessionEvents;
  const followHandle: SessionFollowHandle = subscribe(
    options.sessionId,
    { onEvent: handleEvent, onResync, onError },
    options.initialCursorSeq,
  );

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      followHandle.unsubscribe();
    },
    getCursorSeq: () => followHandle.getCursorSeq(),
  };
}
