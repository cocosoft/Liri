// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话作用域守卫（P3-1，2026-12-21）
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetClientSessionScopeForTests,
  bumpClientSessionEpoch,
  createClientScope,
  guardedCommit,
  isScopeCurrent,
} from "../sessionScope";

beforeEach(() => {
  __resetClientSessionScopeForTests();
});

describe("client sessionScope", () => {
  it("会话未切换且代次未变 ⇒ 作用域有效", () => {
    const scope = createClientScope("s1");
    expect(isScopeCurrent(scope, { messages: [{ session_id: "s1" }] })).toBe(
      true,
    );
  });

  it("切到其他会话 ⇒ 旧作用域失效", () => {
    const scope = createClientScope("s1");
    expect(isScopeCurrent(scope, { messages: [{ session_id: "s2" }] })).toBe(
      false,
    );
    expect(isScopeCurrent(scope, { sessionId: "s2" })).toBe(false);
  });

  it("推进 epoch ⇒ 旧作用域失效（即使会话 id 相同）", () => {
    const scope = createClientScope("s1");
    bumpClientSessionEpoch("s1");
    expect(isScopeCurrent(scope, { messages: [{ session_id: "s1" }] })).toBe(
      false,
    );
  });

  it("epoch 注册表有界淘汰后，旧会话作用域不会复活", () => {
    const oldScope = createClientScope("s-evict");
    for (let i = 0; i < 600; i++) {
      bumpClientSessionEpoch(`evict-${i}`);
    }
    const fresh = createClientScope("s-evict");
    expect(fresh.epoch).not.toBe(oldScope.epoch);
    expect(
      isScopeCurrent(oldScope, { messages: [{ session_id: "s-evict" }] }),
    ).toBe(false);
    expect(
      isScopeCurrent(fresh, { messages: [{ session_id: "s-evict" }] }),
    ).toBe(true);
  });

  it("guardedCommit 对旧作用域不执行提交，对当前作用域执行", () => {
    const scope = createClientScope("s1");
    let committed = 0;
    expect(
      guardedCommit(
        scope,
        () => ({ messages: [{ session_id: "s2" }] }),
        () => {
          committed += 1;
        },
      ),
    ).toBe(false);
    expect(committed).toBe(0);
    expect(
      guardedCommit(
        scope,
        () => ({ messages: [{ session_id: "s1" }] }),
        () => {
          committed += 1;
        },
      ),
    ).toBe(true);
    expect(committed).toBe(1);
  });
});
