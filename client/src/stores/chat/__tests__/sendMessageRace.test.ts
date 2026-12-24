// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 客户端非流式 sendMessage 异步竞态（2026-12-22）
 *
 * Office 文档生成等路径会走非流式 sendMessage；等待后端响应期间切换会话时，
 * 旧会话响应不得写入新会话消息区。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";

const mocks = vi.hoisted(() => ({
  addMessage: vi.fn(),
  sendMessage: vi.fn(),
  updateMessageBlocks: vi.fn(),
}));

vi.mock("@/services/chatService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/chatService")>();
  return {
    ...actual,
    chatService: {
      ...actual.chatService,
      addMessage: mocks.addMessage,
      sendMessage: mocks.sendMessage,
      updateMessageBlocks: mocks.updateMessageBlocks,
    },
    enqueueOutbox: vi.fn(),
    clearOutboxForSession: vi.fn(),
    isSessionGoneError: vi.fn(() => false),
  };
});

vi.mock("@/stores/featureFlags", () => ({
  useFeatureFlagStore: {
    getState: () => ({ flags: { message_queue: false } }),
  },
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
  handleError: vi.fn(),
}));

vi.mock("@/stores/toastStore", () => ({
  toastWarning: vi.fn(),
}));

import { sendMessageImpl } from "../chat-message-send";
import { __resetClientSessionScopeForTests } from "../sessionScope";

function msg(id: string, sessionId: string): Message {
  return {
    id,
    role: "user",
    content: id,
    timestamp: 1,
    session_id: sessionId,
  } as Message;
}

interface FakeState {
  messages: Message[];
  isSending: boolean;
  isInputBlocked: boolean;
  isStreaming: boolean;
  error: string | null;
  errorCode: string | null;
  pendingReplyToId?: string;
  pausedStreams: Record<string, unknown>;
  hasPendingQuestion: Record<string, boolean>;
  checkAbortRecovery: (sessionId: string) => Promise<boolean>;
}

function makeHarness(initial: Partial<FakeState> = {}) {
  let state: FakeState = {
    messages: [],
    isSending: false,
    isInputBlocked: false,
    isStreaming: false,
    error: null,
    errorCode: null,
    pendingReplyToId: undefined,
    pausedStreams: {},
    hasPendingQuestion: {},
    checkAbortRecovery: async () => false,
    ...initial,
  };
  const get = () => state as never;
  const set = (partial: unknown) => {
    const patch =
      typeof partial === "function"
        ? (partial as (s: FakeState) => Partial<FakeState>)(state)
        : (partial as Partial<FakeState>);
    state = { ...state, ...patch };
  };
  return {
    get,
    set,
    read: () => state,
    write: (patch: Partial<FakeState>) => {
      state = { ...state, ...patch };
    },
  };
}

beforeEach(() => {
  __resetClientSessionScopeForTests();
  mocks.addMessage.mockReset().mockResolvedValue(undefined);
  mocks.sendMessage.mockReset();
  mocks.updateMessageBlocks.mockReset().mockResolvedValue(undefined);
});

describe("sendMessageImpl 异步竞态", () => {
  it("等待响应期间切换会话 ⇒ 旧会话响应不写入新会话消息区", async () => {
    let resolveSend!: (value: Message) => void;
    mocks.sendMessage.mockReturnValue(
      new Promise<Message>((resolve) => {
        resolveSend = resolve;
      }),
    );
    const h = makeHarness({
      messages: [msg("a1", "sess-A")],
    });

    const running = sendMessageImpl(
      h.set as never,
      h.get as never,
      "hello",
      "sess-A",
    );
    // 等待写前落盘完成并进入 sendMessage 请求
    await new Promise((r) => setTimeout(r, 0));

    // 请求在途时切到会话 B
    h.write({
      messages: [msg("b1", "sess-B")],
      isSending: false,
      isInputBlocked: false,
    });
    resolveSend({
      id: "a-reply",
      role: "assistant",
      content: "reply from A",
      timestamp: 2,
      session_id: "sess-A",
    } as Message);
    await running;

    expect(h.read().messages.map((m) => m.id)).toEqual(["b1"]);
    expect(h.read().isSending).toBe(false);
  });

  it("消息区为空时显式指定会话（办公助手）：不被作用域检查误弃，正常发送并写入响应", async () => {
    mocks.sendMessage.mockResolvedValue({
      id: "office-reply",
      role: "assistant",
      content: "收到",
      timestamp: 2,
      session_id: "sess-office",
    } as Message);
    const h = makeHarness({ messages: [] });

    await sendMessageImpl(
      h.set as never,
      h.get as never,
      "你好",
      "sess-office",
    );

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    const messages = h.read().messages;
    expect(messages.map((m) => [m.role, m.session_id])).toEqual([
      ["user", "sess-office"],
      ["assistant", "sess-office"],
    ]);
    expect(messages[1]?.content).toBe("收到");
    expect(h.read().isSending).toBe(false);
  });

  it("消息区为其他会话时显式指定会话（办公助手）：照常发送并追加响应", async () => {
    mocks.sendMessage.mockResolvedValue({
      id: "office-reply-2",
      role: "assistant",
      content: "办公回复",
      timestamp: 3,
      session_id: "sess-office",
    } as Message);
    const h = makeHarness({
      messages: [msg("b1", "sess-B")],
    });

    await sendMessageImpl(
      h.set as never,
      h.get as never,
      "帮我总结文档",
      "sess-office",
    );

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.read().messages.map((m) => m.id)).toContain("office-reply-2");
    expect(h.read().isSending).toBe(false);
  });
});
