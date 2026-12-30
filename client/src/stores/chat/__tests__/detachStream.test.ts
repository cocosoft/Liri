/**
 * #2684：切换会话只解除本地订阅（detachStream），不视为用户停止。
 *
 * - controller 仍会被 abort（关闭本地 SSE 读端，后端走宽限/后台继续）
 * - 但不保存 abort checkpoint、不消费消息队列
 * - 被标记为 detached controller（streamMessage catch 据此静默处理）
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import type { Message } from "@/types";
import type { MessageSlice } from "../chat-message.types";
import { createMessageSlice } from "../chat-message.slice";
import { createFileSlice, type FileSlice } from "../chat-file.slice";
import { isStreamDetached } from "../chat-message-shared";
import { __resetClientSessionScopeForTests } from "../sessionScope";

type ChatState = MessageSlice & FileSlice;
const useTestChatStore = create<ChatState>()((...a) => ({
  ...createMessageSlice(...a),
  ...createFileSlice(...a),
}));

function msg(id: string, sessionId: string): Message {
  return {
    id,
    role: "user",
    content: id,
    timestamp: 1,
    session_id: sessionId,
  } as Message;
}

beforeEach(() => {
  __resetClientSessionScopeForTests();
  useTestChatStore.setState({
    messages: [msg("a1", "sess-A")],
    streamControllers: {},
    pausedStreams: {},
    messageQueue: [],
    isStreaming: false,
    activeStreamSessionId: null,
  });
});

describe("#2684 detachStream：切换会话解除本地订阅", () => {
  it("abort 本地读端并标记 detached；清理运行态、不影响队列", () => {
    const abort = vi.fn();
    const controller = { abort } as unknown as AbortController;
    useTestChatStore.setState({
      messages: [msg("a1", "sess-A")],
      streamControllers: { "sess-A": controller },
      activeStreamSessionId: "sess-A",
      isStreaming: true,
      isSending: true,
      streamingStatus: "工具执行中",
      messageQueue: [{ content: "queued", sessionId: "sess-A" }],
    });

    useTestChatStore.getState().detachStream("sess-A");

    expect(abort).toHaveBeenCalledTimes(1);
    expect(isStreamDetached(controller)).toBe(true);
    const s = useTestChatStore.getState();
    expect(s.streamControllers["sess-A"]).toBeUndefined();
    expect(s.isStreaming).toBe(false);
    expect(s.isSending).toBe(false);
    expect(s.streamingStatus).toBe("");
    expect(s.activeStreamSessionId).toBeNull();
    // 切换不应顺带消费原会话消息队列
    expect(s.messageQueue).toEqual([{ content: "queued", sessionId: "sess-A" }]);
  });

  it("挂起流不因切换被解除/中止", () => {
    const abort = vi.fn();
    const controller = { abort } as unknown as AbortController;
    useTestChatStore.setState({
      messages: [msg("a1", "sess-A")],
      streamControllers: {},
      pausedStreams: {
        "sess-A": {
          since: Date.now(),
          phase: "waiting",
          controller,
        },
      },
    });

    useTestChatStore.getState().detachStream("sess-A");

    expect(abort).not.toHaveBeenCalled();
    expect(useTestChatStore.getState().pausedStreams["sess-A"]).toBeDefined();
  });
});
