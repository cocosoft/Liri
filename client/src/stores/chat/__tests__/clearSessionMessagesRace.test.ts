// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * clearSessionMessages 异步竞态守卫（2026-12-22）
 *
 * 清空会话需等待后端 truncate；在途切换会话时，旧请求完成后不得清空新会话消息区
 * 或中止新会话的活跃流。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import type { Message } from "@/types";

const mocks = vi.hoisted(() => ({
  truncateMessages: vi.fn(),
}));

vi.mock("@/services/chatService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/chatService")>();
  return {
    ...actual,
    truncateMessages: mocks.truncateMessages,
  };
});

import type { MessageSlice } from "../chat-message.types";
import { createMessageSlice } from "../chat-message.slice";
import { createFileSlice, type FileSlice } from "../chat-file.slice";
import {
  __resetClientSessionScopeForTests,
  createClientScope,
  isScopeCurrent,
} from "../sessionScope";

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
  mocks.truncateMessages.mockReset();
  useTestChatStore.setState({
    messages: [],
    activeStreamSessionId: null,
    streamControllers: {},
    isStreaming: false,
  });
});

describe("clearSessionMessages 异步竞态", () => {
  it("等待截断期间切换会话 ⇒ 不清空新会话消息区", async () => {
    let resolveTruncate!: () => void;
    mocks.truncateMessages.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveTruncate = resolve;
      }),
    );
    useTestChatStore.setState({
      messages: [msg("a1", "sess-A")],
      activeStreamSessionId: "sess-A",
      streamControllers: {},
    });

    const running = useTestChatStore.getState().clearSessionMessages();
    expect(mocks.truncateMessages).toHaveBeenCalledWith("sess-A", "a1");

    // 请求在途时切到会话 B
    useTestChatStore.setState({
      messages: [msg("b1", "sess-B")],
      activeStreamSessionId: "sess-B",
    });
    resolveTruncate();
    await running;

    const state = useTestChatStore.getState();
    expect(state.messages.map((m) => m.id)).toEqual(["b1"]);
    expect(state.activeStreamSessionId).toBe("sess-B");
  });

  it("clearMessages 清空本地消息也推进旧会话 epoch", () => {
    useTestChatStore.setState({
      messages: [msg("a1", "sess-clear")],
    });
    const oldScope = createClientScope("sess-clear");
    useTestChatStore.getState().clearMessages();
    expect(
      isScopeCurrent(oldScope, { messages: [{ session_id: "sess-clear" }] }),
    ).toBe(false);
  });

  it("P1-18：后端 truncate 失败 ⇒ 不得清空本地消息（否则切回复活）", async () => {
    mocks.truncateMessages.mockRejectedValue(new Error("truncate boom"));
    useTestChatStore.setState({
      messages: [msg("a1", "sess-A")],
      activeStreamSessionId: "sess-A",
      streamControllers: {},
    });

    await useTestChatStore.getState().clearSessionMessages();

    const state = useTestChatStore.getState();
    expect(state.messages.map((m) => m.id)).toEqual(["a1"]);
  });

  it("清空当前会话后推进 epoch ⇒ 旧回调不得写入重建后的同会话消息区", async () => {
    mocks.truncateMessages.mockResolvedValue(undefined);
    useTestChatStore.setState({
      messages: [msg("a1", "sess-A")],
      activeStreamSessionId: "sess-A",
      streamControllers: {},
    });
    const oldScope = createClientScope("sess-A");

    await useTestChatStore.getState().clearSessionMessages();
    // 同一会话重建后，旧作用域也应失效
    expect(
      isScopeCurrent(oldScope, { messages: [{ session_id: "sess-A" }] }),
    ).toBe(false);
  });
});
