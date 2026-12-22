// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 消息操作异步失败回滚的会话作用域守卫（P3-1 迁移，2026-12-22）
 *
 * 同一会话被切走再切回/重建（epoch 推进）时，旧请求失败不得用旧快照覆盖当前消息区。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";

const mocks = vi.hoisted(() => ({
  deleteMessage: vi.fn(),
  truncateMessages: vi.fn(),
}));

vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("@/services/sessionService", () => ({
  sessionService: {
    deleteMessage: mocks.deleteMessage,
    truncateMessages: mocks.truncateMessages,
  },
}));

import {
  deleteMessageImpl,
  rollbackToMessageImpl,
} from "../chat-message-actions";
import {
  __resetClientSessionScopeForTests,
  bumpClientSessionEpoch,
} from "../sessionScope";

const SID = "sid-message-race";

function msg(id: string, role: "user" | "assistant"): Message {
  return {
    id,
    role,
    session_id: SID,
    timestamp: 1000,
    content: id,
  } as Message;
}

function harness() {
  let state: Record<string, unknown> = {
    messages: [msg("u1", "user"), msg("u2", "user")],
    rollbackSnapshot: null,
    isStreaming: false,
  };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  const get = () => state;
  return { set, get };
}

beforeEach(() => {
  __resetClientSessionScopeForTests();
  mocks.deleteMessage.mockReset();
  mocks.truncateMessages.mockReset();
});

describe("message async rollback scope guard", () => {
  it("deleteMessage 失败时 epoch 已推进 ⇒ 不回滚旧消息快照", async () => {
    let rejectDelete!: (err: Error) => void;
    mocks.deleteMessage.mockReturnValue(
      new Promise((_, reject) => {
        rejectDelete = reject;
      }),
    );
    const h = harness();

    const running = deleteMessageImpl(
      h.set as never,
      h.get as never,
      "u1",
    );
    await vi.waitFor(() =>
      expect(mocks.deleteMessage).toHaveBeenCalledTimes(1),
    );
    bumpClientSessionEpoch(SID);
    rejectDelete(new Error("boom"));
    await expect(running).rejects.toThrow("boom");

    expect((h.get().messages as Message[]).length).toBe(1);
  });

  it("rollbackToMessage 失败时 epoch 已推进 ⇒ 不回滚旧快照", async () => {
    let rejectTruncate!: (err: Error) => void;
    mocks.truncateMessages.mockReturnValue(
      new Promise((_, reject) => {
        rejectTruncate = reject;
      }),
    );
    const h = harness();

    const running = rollbackToMessageImpl(
      h.set as never,
      h.get as never,
      "u2",
    );
    await vi.waitFor(() =>
      expect(mocks.truncateMessages).toHaveBeenCalledTimes(1),
    );
    bumpClientSessionEpoch(SID);
    rejectTruncate(new Error("truncate failed"));
    await expect(running).rejects.toThrow("truncate failed");

    expect((h.get().messages as Message[]).length).toBe(1);
    expect(h.get().rollbackSnapshot).not.toBeNull();
  });
});
