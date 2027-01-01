// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * U-05（2026-10-19）：加载更早消息必须复用 `setMessagesImpl` 的整表归一化。
 *
 * 回归点：原实现只按消息 id 去重后前插 ⇒ 旧页保持“多条 assistant 气泡 + 裸 tool 消息”
 * 形态，与最新页（已合并）不一致，表现为“加载更早后回复割裂”。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";

const mocks = vi.hoisted(() => ({
  loadConversation: vi.fn(),
}));

vi.mock("@/utils/planRestore", () => ({ restorePlanTasks: vi.fn() }));
vi.mock("../chat-history.slice", () => ({
  setSessionCache: vi.fn(),
  enqueueSaveBlocks: vi.fn(),
}));
vi.mock("@/services/sessionService", () => ({
  sessionService: { loadConversation: mocks.loadConversation },
}));

import { loadOlderMessagesImpl } from "../chat-message-actions";
import {
  __resetClientSessionScopeForTests,
  bumpClientSessionEpoch,
} from "../sessionScope";

const SID = "sid-u05";

function msg(
  partial: Partial<Message> & Pick<Message, "id" | "role">,
): Message {
  return {
    session_id: SID,
    timestamp: 1000,
    content: "",
    ...partial,
  } as Message;
}

/** 更早一页：user → assistant(含 tool_call 块) → tool 结果（裸消息） */
function olderPage(): Message[] {
  return [
    msg({ id: "u1", role: "user", content: "早先的问题", lastEventSeq: 1 }),
    msg({
      id: "a1",
      role: "assistant",
      content: "A",
      lastEventSeq: 2,
      blocks: [
        { id: "b1", type: "text", content: "A" },
        {
          id: "b2",
          type: "tool_call",
          toolCallId: "call_1",
          toolCall: { id: "call_1", name: "grep", arguments: {} },
        },
      ] as never,
    }),
    msg({
      id: "t1",
      role: "tool",
      toolCallId: "call_1",
      content: "RESULT",
      lastEventSeq: 3,
    }),
  ];
}

function harness(initial: Record<string, unknown>) {
  let state = {
    messages: [] as Message[],
    sessionFiles: [],
    hasOlder: true,
    oldestSeq: 10,
    loadingOlder: false,
    isStreaming: false,
    ...initial,
  };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  const get = () => state;
  return { set, get };
}

describe("loadOlderMessagesImpl — 复用整表归一化（U-05）", () => {
  beforeEach(() => {
    __resetClientSessionScopeForTests();
    mocks.loadConversation.mockReset();
  });

  it("合并连续 assistant + 回填 tool 结果 + 更新分页状态", async () => {
    mocks.loadConversation.mockResolvedValue({
      messages: olderPage(),
      hasMore: true,
    });
    const current = msg({
      id: "a2",
      role: "assistant",
      content: "B",
      lastEventSeq: 4,
      blocks: [{ id: "b3", type: "text", content: "B" }] as never,
    });
    const h = harness({ messages: [current], oldestSeq: 4 });

    await loadOlderMessagesImpl(h.set as never, h.get as never);

    const messages = h.get().messages as Message[];
    // 裸 tool 消息被吸收；a1 + a2 合并为一条 assistant（不再是多个气泡）
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    const merged = messages[1];
    expect(merged.content).toContain("A");
    expect(merged.content).toContain("B");
    const toolBlock = merged.blocks?.find((b) => b.type === "tool_call");
    expect(toolBlock?.toolCall?.result).toContain("RESULT");

    expect(h.get().hasOlder).toBe(true);
    expect(h.get().oldestSeq).toBe(1);
    expect(h.get().loadingOlder).toBe(false);
  });

  it("流式进行中 ⇒ 不请求、不前插", async () => {
    const h = harness({
      messages: [msg({ id: "a2", role: "assistant", content: "B" })],
      oldestSeq: 4,
      isStreaming: true,
    });

    await loadOlderMessagesImpl(h.set as never, h.get as never);

    expect(mocks.loadConversation).not.toHaveBeenCalled();
    expect((h.get().messages as Message[]).length).toBe(1);
  });

  it("SESS-05：请求在途期间切换会话 ⇒ 丢弃旧会话更早页，不污染新会话与游标", async () => {
    const pending = deferred<{ messages: Message[]; hasMore: boolean }>();
    mocks.loadConversation.mockReturnValue(pending.promise);
    const h = harness({
      messages: [msg({ id: "a2", role: "assistant", content: "B" })],
      oldestSeq: 4,
    });

    const p = loadOlderMessagesImpl(h.set as never, h.get as never);
    // 请求在途时切到另一个会话：消息区已是新会话（sid-other）
    const otherMsg = {
      ...msg({ id: "x1", role: "user" }),
      session_id: "sid-other",
    };
    h.set({ messages: [otherMsg], oldestSeq: 99, hasOlder: true });

    pending.resolve({ messages: olderPage(), hasMore: true });
    await p;

    // 新会话消息未被旧页污染、游标未被旧会话覆盖
    expect((h.get().messages as Message[]).map((m) => m.id)).toEqual(["x1"]);
    expect(h.get().oldestSeq).toBe(99);
    expect(h.get().loadingOlder).toBe(false);
  });

  it("消息为空但 store 有 currentSessionId/activeStreamSessionId ⇒ 仍可加载更早（#2810）", async () => {
    mocks.loadConversation.mockResolvedValue({
      messages: olderPage(),
      hasMore: false,
    });
    const h = harness({
      messages: [],
      oldestSeq: 10,
      nextCursor: "cursor-1",
      currentSessionId: SID,
    });
    await loadOlderMessagesImpl(h.set as never, h.get as never);
    expect(mocks.loadConversation).toHaveBeenCalledWith(
      SID,
      expect.objectContaining({ cursor: "cursor-1" }),
    );
    expect((h.get().messages as Message[]).length).toBeGreaterThan(0);
  });

  it("优先使用服务端 nextCursor，并更新 nextCursor/projectionRevision", async () => {
    mocks.loadConversation.mockResolvedValue({
      messages: olderPage(),
      hasMore: true,
      nextCursor: "cursor-older",
      projectionRevision: "1:12:3",
    });
    const current = msg({
      id: "a2",
      role: "assistant",
      content: "B",
      firstEventSeq: 4,
    });
    const h = harness({
      messages: [current],
      oldestSeq: 4,
      nextCursor: "cursor-current",
      projectionRevision: "1:12:3",
    });
    await loadOlderMessagesImpl(h.set as never, h.get as never);
    const call = mocks.loadConversation.mock.calls[0];
    expect(call?.[0]).toBe(SID);
    expect(call?.[1]).toMatchObject({
      limit: 30,
      cursor: "cursor-current",
      maxVisible: 10,
    });
    expect(h.get().nextCursor).toBe("cursor-older");
    expect(h.get().projectionRevision).toBe("1:12:3");
  });

  it("追加导致 projectionRevision 推进：cursor 有效页仍合并并更新 revision", async () => {
    mocks.loadConversation.mockResolvedValue({
      messages: olderPage(),
      hasMore: true,
      nextCursor: "cursor-old",
      projectionRevision: "rev-new",
    });
    const current = msg({
      id: "a2",
      role: "assistant",
      content: "B",
      firstEventSeq: 4,
    });
    const h = harness({
      messages: [current],
      oldestSeq: 4,
      nextCursor: "cursor-current",
      projectionRevision: "rev-old",
    });
    await loadOlderMessagesImpl(h.set as never, h.get as never);
    expect((h.get().messages as Message[]).map((m) => m.id)).toEqual([
      "u1",
      "a1",
    ]);
    expect(h.get().messages[1]?.content).toContain("B");
    expect(h.get().projectionRevision).toBe("rev-new");
    expect(h.get().nextCursor).toBe("cursor-old");
    expect(h.get().loadingOlder).toBe(false);
  });

  it("SESS-05b：同会话 epoch 已推进 ⇒ 旧分页结果丢弃且不清理新请求 loading 态", async () => {
    const pending = deferred<{ messages: Message[]; hasMore: boolean }>();
    mocks.loadConversation.mockReturnValue(pending.promise);
    const current = msg({
      id: "a2",
      role: "assistant",
      content: "B",
      lastEventSeq: 4,
    });
    const h = harness({
      messages: [current],
      oldestSeq: 4,
      loadingOlder: false,
    });

    const p = loadOlderMessagesImpl(h.set as never, h.get as never);
    bumpClientSessionEpoch(SID);
    // 新一代请求已把 loadingOlder 置为 true
    h.set({ loadingOlder: true });

    pending.resolve({ messages: olderPage(), hasMore: true });
    await p;

    expect((h.get().messages as Message[]).map((m) => m.id)).toEqual(["a2"]);
    expect(h.get().loadingOlder).toBe(true);
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
