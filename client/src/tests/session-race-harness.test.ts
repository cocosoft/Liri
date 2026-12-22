// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话竞态演练（P3-1，2026-12-21）
 *
 * 模拟旧会话异步响应在用户切换会话后才返回：作用域守卫必须丢弃旧结果，
 * 不得覆盖新会话消息/分页游标。
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetClientSessionScopeForTests,
  createClientScope,
  guardedCommit,
} from "../stores/chat/sessionScope";

beforeEach(() => {
  __resetClientSessionScopeForTests();
});

describe("session race harness", () => {
  it("旧会话加载响应迟到 ⇒ 不覆盖新会话消息与游标", async () => {
    const state = {
      messages: [{ session_id: "A", id: "a1" }],
      oldestSeq: 10,
    };
    const get = () => state;
    const scopeA = createClientScope("A");

    const loadA = Promise.resolve({
      sessionId: "A",
      messages: [{ session_id: "A", id: "a-old" }],
    });

    // 用户切到 B（新会话消息区已就位）
    state.messages = [{ session_id: "B", id: "b1" }];
    state.oldestSeq = 99;
    const loaded = await loadA;
    const committed = guardedCommit(scopeA, get, () => {
      state.messages = loaded.messages;
      state.oldestSeq = 1;
    });
    expect(committed).toBe(false);
    expect(state.messages).toEqual([{ session_id: "B", id: "b1" }]);
    expect(state.oldestSeq).toBe(99);
  });

  it("当前会话加载响应 ⇒ 正常提交", async () => {
    const state = { messages: [{ session_id: "A", id: "a1" }], oldestSeq: 10 };
    const scopeA = createClientScope("A");
    const committed = guardedCommit(scopeA, () => state, () => {
      state.messages = [{ session_id: "A", id: "a-old" } as never];
      state.oldestSeq = 1;
    });
    expect(committed).toBe(true);
    expect(state.messages.map((m) => m.id)).toEqual(["a-old"]);
    expect(state.oldestSeq).toBe(1);
  });
});
