/**
 * P1-15/P1-21：停止按钮只作用于当前 UI 会话（含挂起流），不误停后台流。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import type { Message } from "@/types";
import type { MessageSlice } from "../chat-message.types";
import { createMessageSlice } from "../chat-message.slice";
import { createFileSlice, type FileSlice } from "../chat-file.slice";
import {
  __resetClientSessionScopeForTests,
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

const abortA = vi.fn();
const abortB = vi.fn();

beforeEach(() => {
  __resetClientSessionScopeForTests();
  abortA.mockReset();
  abortB.mockReset();
  useTestChatStore.setState({
    messages: [msg("a1", "sess-A")],
    activeStreamSessionId: "sess-B",
    streamControllers: {
      "sess-A": { abort: abortA } as unknown as AbortController,
      "sess-B": { abort: abortB } as unknown as AbortController,
    },
    pausedStreams: {},
    isStreaming: true,
  });
});

describe("stopMessage 目标选择（P1-15/P1-21）", () => {
  it("当前 UI 是 A、全局 activeStream 是 B ⇒ 只中止 A", () => {
    useTestChatStore.getState().stopMessage();
    expect(abortA).toHaveBeenCalledTimes(1);
    expect(abortB).not.toHaveBeenCalled();
    expect(useTestChatStore.getState().streamControllers["sess-B"]).toBeDefined();
  });

  it("当前 UI 会话语流处于挂起态 ⇒ 放弃挂起流（不再因 controller 不在 streamControllers 失效）", () => {
    const pausedAbort = vi.fn();
    useTestChatStore.setState({
      messages: [msg("a1", "sess-A")],
      activeStreamSessionId: null,
      streamControllers: {},
      pausedStreams: {
        "sess-A": {
          since: Date.now(),
          phase: "waiting",
          controller: { abort: pausedAbort } as unknown as AbortController,
        },
      },
    });
    useTestChatStore.getState().stopMessage();
    expect(pausedAbort).toHaveBeenCalledTimes(1);
    expect(useTestChatStore.getState().pausedStreams["sess-A"]).toBeUndefined();
  });
});
