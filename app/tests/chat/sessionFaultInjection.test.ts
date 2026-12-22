// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 后端会话故障注入时序套件（P4-1，2026-12-21）
 *
 * 覆盖 6 类时序：过期作用域、重复结果、挂起轮终态、并发 turn/end、epoch 推进中断、
 * 延迟校验后作用域失效。全部使用真实 EventLogStorage + 隔离数据目录。
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'fs';
import { join } from 'path';
import {
  resolveDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import {
  __resetSessionExecutionScopeForTests,
  advanceSessionEpoch,
  createExecutionScope,
  isScopeCurrent,
} from '../../src/chat/manager/sessionExecutionScope';
import { __resetTurnEndRegistry } from '../../src/chat/turnEndRegistry';

let counter = 0;
const PREFIX = `fault_${Date.now()}`;

function ev<T extends LiriEvent['type']>(
  type: T,
  data: LiriEventMap[T],
  sessionId: string
): LiriEvent<T> {
  return {
    type,
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId,
    data,
  };
}

function makeStore(): { store: ChatEventLogStore; sessionId: string } {
  const sessionId = `${PREFIX}_${++counter}`;
  mkdirSync(
    join(resolveDataDir(), 'sessions', resolveWorktreeHash(), sessionId),
    { recursive: true }
  );
  const store = new ChatEventLogStore({
    getCurrentSessionId: () => null,
    isCodeContext: () => false,
    getToolCallSeqMap: () => new Map(),
    getToolCallSeqMapRebuilt: () => new Set(),
    getToolResultCallIds: () => new Set(),
    getToolCallNameMap: () => new Map(),
  });
  return { store, sessionId };
}

async function events(
  store: ChatEventLogStore,
  sessionId: string
): Promise<LiriEvent[]> {
  return store.getOrCreateEventLog(sessionId).read();
}

beforeEach(() => {
  __resetTurnEndRegistry();
  __resetSessionExecutionScopeForTests();
});

describe("后端故障注入时序", () => {
  test("1. 旧 epoch 的异步提交被拒绝且不落盘", async () => {
    const { store, sessionId } = makeStore();
    const scope = createExecutionScope(sessionId, 1);
    await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 1 }, sessionId),
      { executionScope: scope }
    );
    advanceSessionEpoch(sessionId);
    const late = await store.appendStreamEvent(
      sessionId,
      ev("turn/end", { turn: 1, finishReason: "stop" }, sessionId),
      { executionScope: scope }
    );
    expect(late).toMatchObject({
      ok: false,
      reason: "STALE_EXECUTION_COMMIT",
    });
    expect((await events(store, sessionId)).length).toBe(1);
  });

  test("2. 延迟回调期间 epoch 推进 ⇒ 第二次校验拒绝写入", async () => {
    const { store, sessionId } = makeStore();
    const scope = createExecutionScope(sessionId, 1);
    await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 1 }, sessionId),
      { executionScope: scope }
    );
    // 模拟另一个写入者推进 epoch（切换/删除/新执行）后再迟到提交
    advanceSessionEpoch(sessionId);
    expect(isScopeCurrent(scope)).toBe(false);
    const late = await store.appendStreamEvent(
      sessionId,
      ev(
        "assistant/text",
        { messageId: "m-late", content: "late" },
        sessionId
      ),
      { executionScope: scope }
    );
    expect(late.reason).toBe("STALE_EXECUTION_COMMIT");
    expect((await events(store, sessionId)).length).toBe(1);
  });

  test("3. 挂起期间新 turn/start 被不变量护栏拒绝", async () => {
    const { store, sessionId } = makeStore();
    await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 1 }, sessionId)
    );
    await store.appendStreamEvent(
      sessionId,
      ev(
        "session/suspension",
        { phase: "suspended", turn: 1, terminationReason: "awaiting_approval" },
        sessionId
      )
    );
    const overlap = await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 2 }, sessionId)
    );
    expect(overlap.ok).toBe(false);
    expect(overlap.violation?.code).toBe("TURN_START_WHILE_SUSPENDED");
    expect((await events(store, sessionId)).length).toBe(2);
  });

  test("4. 挂起轮直接 turn/end 被拒绝，合法 expired 收口可继续", async () => {
    const { store, sessionId } = makeStore();
    await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 1 }, sessionId)
    );
    await store.appendStreamEvent(
      sessionId,
      ev(
        "session/suspension",
        { phase: "suspended", turn: 1, terminationReason: "awaiting_approval" },
        sessionId
      )
    );
    const illegal = await store.appendStreamEvent(
      sessionId,
      ev("turn/end", { turn: 1, finishReason: "canceled" }, sessionId)
    );
    expect(illegal.violation?.code).toBe("SUSPENDED_TURN_ENDED");
    const expired = await store.appendStreamEvent(
      sessionId,
      ev(
        "session/suspension",
        { phase: "expired", turn: 1, reason: "approval_expired" },
        sessionId
      )
    );
    expect(expired.ok).toBe(true);
    const end = await store.appendStreamEvent(
      sessionId,
      ev(
        "turn/end",
        {
          turn: 1,
          finishReason: "canceled",
          terminationReason: "approval_expired",
        },
        sessionId
      )
    );
    expect(end.ok).toBe(true);
  });

  test("5. 并发重复 turn/end 只允许一个写入", async () => {
    const { store, sessionId } = makeStore();
    await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 1 }, sessionId)
    );
    const [a, b] = await Promise.all([
      store.appendStreamEvent(
        sessionId,
        ev("turn/end", { turn: 1, finishReason: "stop" }, sessionId)
      ),
      store.appendStreamEvent(
        sessionId,
        ev("turn/end", { turn: 1, finishReason: "canceled" }, sessionId)
      ),
    ]);
    expect([a.ok, b.ok].filter(Boolean).length).toBe(1);
    expect((await events(store, sessionId)).length).toBe(2);
  });

  test("6. 重复 tool/result 在真实结果后到达被拒绝", async () => {
    const { store, sessionId } = makeStore();
    await store.appendStreamEvent(
      sessionId,
      ev("turn/start", { turn: 1 }, sessionId)
    );
    const call = await store.appendStreamEvent(
      sessionId,
      ev(
        "assistant/tool_call",
        { toolCallId: "call-1", name: "grep", args: { pattern: "x" } },
        sessionId
      )
    );
    const real = await store.appendStreamEvent(
      sessionId,
      ev(
        "tool/result",
        { callSeq: call.tailSeq, toolCallId: "call-1", result: "real" },
        sessionId
      )
    );
    expect(real.ok).toBe(true);
    const lateFake = await store.appendStreamEvent(
      sessionId,
      ev(
        "tool/result",
        { callSeq: call.tailSeq, toolCallId: "call-1", result: "fake" },
        sessionId
      )
    );
    expect(lateFake.violation?.code).toBe("DUPLICATE_TOOL_RESULT");
    expect((await events(store, sessionId)).length).toBe(3);
  });
});
