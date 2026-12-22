// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话故障注入时序套件（P4-1，2026-12-21）
 *
 * 模拟旧请求迟到、快速切换、epoch 推进、后台活动等 6 类时序。
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetClientSessionScopeForTests,
  bumpClientSessionEpoch,
  createClientScope,
  guardedCommit,
  isScopeCurrent,
} from "../stores/chat/sessionScope";
import { deriveSessionViewState } from "../stores/chat/deriveSessionViewState";

beforeEach(() => {
  __resetClientSessionScopeForTests();
});

describe("前端故障注入时序", () => {
  it("1. 旧会话加载响应迟到 ⇒ 丢弃", async () => {
    const state = { messages: [{ session_id: "A" }], cursor: 10 };
    const scopeA = createClientScope("A");
    const response = Promise.resolve({ sessionId: "A", messages: ["old"] });
    state.messages = [{ session_id: "B" }];
    const loaded = await response;
    expect(
      guardedCommit(scopeA, () => state, () => {
        state.messages = [{ session_id: loaded.sessionId }];
        state.cursor = 1;
      })
    ).toBe(false);
    expect(state.messages).toEqual([{ session_id: "B" }]);
    expect(state.cursor).toBe(10);
  });

  it("2. 旧 epoch 回调（会话 id 仍相同）⇒ 丢弃", () => {
    const scope = createClientScope("A");
    bumpClientSessionEpoch("A");
    const state = { messages: [{ session_id: "A" }] };
    expect(
      guardedCommit(scope, () => state, () => {
        state.messages = [];
      })
    ).toBe(false);
    expect(state.messages).toHaveLength(1);
  });

  it("3. 流收尾迟到不覆盖新流状态", () => {
    const oldScope = createClientScope("A");
    const state = { messages: [{ session_id: "A" }], streaming: true };
    // 新流启动：推进 epoch
    bumpClientSessionEpoch("A");
    const newScope = createClientScope("A");
    expect(isScopeCurrent(oldScope, state)).toBe(false);
    expect(isScopeCurrent(newScope, state)).toBe(true);
    expect(
      guardedCommit(oldScope, () => state, () => {
        state.streaming = false;
      })
    ).toBe(false);
    expect(state.streaming).toBe(true);
  });

  it("4. 快速 A→B→A 切换后旧 A 作用域仍失效", () => {
    const scopeA1 = createClientScope("A");
    bumpClientSessionEpoch("A"); // 离开 A
    bumpClientSessionEpoch("B"); // 进入 B / 离开 B
    bumpClientSessionEpoch("A"); // 回到 A
    expect(isScopeCurrent(scopeA1, { sessionId: "A" })).toBe(false);
    expect(isScopeCurrent(createClientScope("A"), { sessionId: "A" })).toBe(
      true
    );
  });

  it("5. 审批对账迟到结果在切换后丢弃", async () => {
    const state = { messages: [{ session_id: "A" }], pending: new Set(["i1"]) };
    const scope = createClientScope("A");
    const reconcile = Promise.resolve({ inboxId: "i1", resolved: true });
    state.messages = [{ session_id: "B" }];
    const result = await reconcile;
    expect(
      guardedCommit(scope, () => state, () => {
        state.pending.delete(result.inboxId);
      })
    ).toBe(false);
    expect(state.pending.has("i1")).toBe(true);
  });

  it("6. 后台压缩运行中视图状态不得显示空闲", () => {
    expect(
      deriveSessionViewState({
        sessionStatus: "idle",
        backgroundActivity: { kind: "compaction", running: true },
      }).phase
    ).toBe("running");
  });
});
