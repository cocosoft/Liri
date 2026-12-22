// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * regenerate / retryFromError 异步竞态（2026-12-22）
 *
 * 两者在截断旧消息后需等待 resolveWorkMode 动态导入完成；期间切换会话时
 * 不得再向旧会话启动新的流式请求或写入旧错误。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  truncateMessages: vi.fn(),
  streamMessage: vi.fn(),
}));

vi.mock("@/services/chatService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/chatService")>();
  return {
    ...actual,
    chatService: actual.chatService,
    truncateMessages: mocks.truncateMessages,
  };
});

vi.mock("@/services/sessionService", () => ({
  sessionService: {},
}));

vi.mock("@/stores/featureFlags", () => ({
  useFeatureFlagStore: {
    getState: () => ({ flags: { message_queue: false } }),
  },
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
  handleError: vi.fn(),
}));

vi.mock("../../sessionStore", () => ({
  useSessionStore: {
    getState: () => ({ sessions: [] }),
  },
}));

import type { Message } from "@/types";
import {
  continueGenerationImpl,
  regenerateMessageImpl,
  retryFromErrorImpl,
} from "../chat-message-actions";
import { __resetClientSessionScopeForTests } from "../sessionScope";

function msg(
  id: string,
  sessionId: string,
  role: "user" | "assistant" = "user",
): Message {
  return {
    id,
    role,
    content: id,
    timestamp: 1,
    session_id: sessionId,
  } as Message;
}

function makeHarness(initial: { messages: Message[] }) {
  let state = {
    messages: initial.messages,
    isStreaming: false,
    isSending: false,
    isInputBlocked: false,
    editTarget: null,
    pendingReplyToId: undefined as string | undefined,
    streamControllers: {} as Record<string, AbortController>,
    error: null as string | null,
    errorCode: null as string | null,
    streamMessage: mocks.streamMessage,
  };
  const get = () => state as never;
  const set = (partial: unknown) => {
    const patch =
      typeof partial === "function"
        ? (partial as (s: typeof state) => Partial<typeof state>)(state)
        : (partial as Partial<typeof state>);
    state = { ...state, ...patch };
  };
  return {
    get,
    set,
    read: () => state,
    write: (patch: Partial<typeof state>) => {
      state = { ...state, ...patch };
    },
  };
}

beforeEach(() => {
  __resetClientSessionScopeForTests();
  mocks.truncateMessages.mockReset().mockResolvedValue(undefined);
  mocks.streamMessage.mockReset().mockResolvedValue(undefined);
});

describe("regenerate / retryFromError 异步竞态", () => {
  it("regenerate 等待 workMode 期间切换会话 ⇒ 不向旧会话启动新流", async () => {
    const h = makeHarness({
      messages: [msg("u1", "sess-A"), msg("a1", "sess-A", "assistant")],
    });
    const running = regenerateMessageImpl(
      h.set as never,
      h.get as never,
      "a1",
      "sess-A",
    );
    h.write({ messages: [msg("b1", "sess-B")] });
    await running;

    expect(mocks.streamMessage).not.toHaveBeenCalled();
  });

  it("retryFromError 等待 workMode 期间切换会话 ⇒ 不向旧会话启动新流", async () => {
    const h = makeHarness({
      messages: [msg("u1", "sess-A"), msg("a1", "sess-A", "assistant")],
    });
    const running = retryFromErrorImpl(
      h.set as never,
      h.get as never,
      "a1",
      "sess-A",
    );
    h.write({ messages: [msg("b1", "sess-B")] });
    await running;

    expect(mocks.streamMessage).not.toHaveBeenCalled();
  });

  it("continueGeneration 流失败时若已切换会话 ⇒ 不写入新会话错误态", async () => {
    let rejectStream!: (err: Error) => void;
    mocks.streamMessage.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectStream = reject;
      }),
    );
    const h = makeHarness({
      messages: [msg("a1", "sess-A", "assistant")],
    });
    const running = continueGenerationImpl(
      h.set as never,
      h.get as never,
      "a1",
      "sess-A",
    );
    h.write({ messages: [msg("b1", "sess-B")], error: null });
    rejectStream(new Error("stream failed"));
    await running;

    expect(h.read().error).toBeNull();
    expect(h.read().messages.map((m) => m.id)).toEqual(["b1"]);
  });
});
