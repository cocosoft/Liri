// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `turn/end` 原子占位（2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机同一 turn 出现两条 `turn/end`：synthetic `canceled` 与后续 `no_progress`。
 * 根因是各写者「先 hasTurnEnded 再 await append」，检查与写入之间可被另一写者插入。
 * 本用例钉住 `ChatEventLogStore.appendStreamEvent` 的中央占位：同一 turn 只允许一次。
 */
import { beforeEach, describe, expect, it } from 'bun:test';

import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import { __resetTurnEndRegistry } from '../../src/chat/turnEndRegistry';

const SESSION_ID = 'session-turn-end-once';

type AppendFn = (
  event: unknown
) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;

interface StoreUnderTest {
  getOrCreateEventLog: (sessionId: string) => {
    exists: () => boolean;
    append: AppendFn;
  };
  appendStreamEvent: (
    sessionId: string,
    event: unknown
  ) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
}

function makeStore(append: AppendFn): StoreUnderTest {
  const store = Object.create(ChatEventLogStore.prototype) as StoreUnderTest;
  store.getOrCreateEventLog = () => ({ exists: () => true, append });
  return store;
}

function turnEnd(turn: number) {
  return {
    type: 'turn/end',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: SESSION_ID,
    data: { turn, finishReason: 'stop' },
  };
}

beforeEach(() => {
  __resetTurnEndRegistry();
});

describe('ChatEventLogStore.appendStreamEvent：turn/end 单写者', () => {
  it('同一 turn 第二次写入被拒绝，不落到 eventLog', async () => {
    let appends = 0;
    const store = makeStore(async () => {
      appends += 1;
      return { ok: true, tailSeq: appends };
    });

    const first = await store.appendStreamEvent(SESSION_ID, turnEnd(1));
    const second = await store.appendStreamEvent(SESSION_ID, turnEnd(1));

    expect(first.ok).toBe(true);
    expect(second).toEqual({
      ok: false,
      reason: 'duplicate-turn-end',
      tailSeq: 0,
    });
    expect(appends).toBe(1);
  });

  it('首次写入失败 ⇒ 归还占位，后续写者可补写', async () => {
    let fail = true;
    const store = makeStore(async () =>
      fail
        ? { ok: false, reason: 'boom', tailSeq: 0 }
        : { ok: true, tailSeq: 1 }
    );

    const failed = await store.appendStreamEvent(SESSION_ID, turnEnd(2));
    expect(failed.ok).toBe(false);

    fail = false;
    const retried = await store.appendStreamEvent(SESSION_ID, turnEnd(2));
    expect(retried.ok).toBe(true);
  });

  it('不同 turn 互不影响', async () => {
    const store = makeStore(async () => ({ ok: true, tailSeq: 1 }));

    expect((await store.appendStreamEvent(SESSION_ID, turnEnd(3))).ok).toBe(
      true
    );
    expect((await store.appendStreamEvent(SESSION_ID, turnEnd(4))).ok).toBe(
      true
    );
  });
});
