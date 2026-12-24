// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 后端执行作用域（P1-3，2026-12-21）
 *
 * 契约：
 * - 作用域绑定 sessionId + epoch；推进 epoch 后旧作用域失效；
 * - 旧作用域提交返回 STALE_EXECUTION_COMMIT 并计数，不落盘；
 * - 事件追加边界支持携带 executionScope，旧作用域事件被拒绝且不推进状态。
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
  activateExecutionScope,
  advanceSessionEpoch,
  assertScopeCurrent,
  createExecutionScope,
  createScopedStreamAppender,
  deactivateExecutionScope,
  getActiveExecutionScope,
  getStaleExecutionCommitCount,
  isScopeCurrent,
  runInSessionScope,
  StaleExecutionScopeError,
  withActiveExecutionScope,
} from '../../src/chat/manager/sessionExecutionScope';
import { createScopedStreamHost } from '../../src/chat/orchestrator/scopedStreamHost';
import { __resetTurnEndRegistry } from '../../src/chat/turnEndRegistry';

let counter = 0;
const PREFIX = `scope_session_${Date.now()}`;

function nextSessionId(): string {
  return `${PREFIX}_${++counter}`;
}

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

beforeEach(() => {
  __resetSessionExecutionScopeForTests();
  __resetTurnEndRegistry();
});

describe('sessionExecutionScope', () => {
  test('推进 epoch 后旧作用域失效，新作用域有效', () => {
    const sessionId = nextSessionId();
    const oldScope = createExecutionScope(sessionId, 1);
    expect(isScopeCurrent(oldScope)).toBe(true);
    const nextEpoch = advanceSessionEpoch(sessionId);
    expect(nextEpoch).toBe(oldScope.epoch + 1);
    expect(isScopeCurrent(oldScope)).toBe(false);
    const newScope = createExecutionScope(sessionId, 1);
    expect(newScope.epoch).toBe(nextEpoch);
    expect(isScopeCurrent(newScope)).toBe(true);
  });

  test('旧作用域 assert 抛 STALE_EXECUTION_COMMIT 并计数', () => {
    const sessionId = nextSessionId();
    const oldScope = createExecutionScope(sessionId, 1);
    advanceSessionEpoch(sessionId);
    expect(() => assertScopeCurrent(oldScope)).toThrow(
      StaleExecutionScopeError
    );
    try {
      assertScopeCurrent(oldScope);
    } catch (error) {
      expect((error as StaleExecutionScopeError).code).toBe(
        'STALE_EXECUTION_COMMIT'
      );
    }
    expect(getStaleExecutionCommitCount()).toBe(2);
  });

  test('runInSessionScope 对旧作用域不执行函数体并拒绝', async () => {
    const sessionId = nextSessionId();
    const oldScope = createExecutionScope(sessionId, 1);
    advanceSessionEpoch(sessionId);
    let ran = false;
    await expect(
      runInSessionScope(oldScope, async () => {
        ran = true;
        return 'ok';
      })
    ).rejects.toMatchObject({ code: 'STALE_EXECUTION_COMMIT' });
    expect(ran).toBe(false);
  });

  test('runInSessionScope 当前作用域正常执行，执行期间推进 epoch 则拒绝提交', async () => {
    const sessionId = nextSessionId();
    const scope = createExecutionScope(sessionId, 1);
    await expect(runInSessionScope(scope, async () => 'ok')).resolves.toBe(
      'ok'
    );
    await expect(
      runInSessionScope(scope, async () => {
        advanceSessionEpoch(sessionId);
        return 'late';
      })
    ).rejects.toMatchObject({ code: 'STALE_EXECUTION_COMMIT' });
  });

  test('epoch 注册表有界淘汰后，旧会话作用域不会复活', () => {
    const sessionId = nextSessionId();
    const oldScope = createExecutionScope(sessionId, 1);
    for (let i = 0; i < 1100; i++) {
      advanceSessionEpoch(`evict_${i}`);
    }
    const fresh = createExecutionScope(sessionId, 1);
    expect(fresh.epoch).not.toBe(oldScope.epoch);
    expect(isScopeCurrent(oldScope)).toBe(false);
    expect(isScopeCurrent(fresh)).toBe(true);
  });

  test('活跃执行作用域的会话不被 epoch LRU 淘汰（P2）', () => {
    const sessionId = nextSessionId();
    const activeScope = createExecutionScope(sessionId, 1);
    activateExecutionScope(activeScope);
    for (let i = 0; i < 1100; i++) {
      advanceSessionEpoch(`evict_with_active_${i}`);
    }
    expect(isScopeCurrent(activeScope)).toBe(true);
    expect(getActiveExecutionScope(sessionId)).toBe(activeScope);
    deactivateExecutionScope(activeScope);
    expect(getActiveExecutionScope(sessionId)).toBeUndefined();
  });

  test('事件追加携带旧 executionScope 被拒绝且不落盘', async () => {
    const sessionId = nextSessionId();
    mkdirSync(
      join(resolveDataDir(), 'sessions', resolveWorktreeHash(), sessionId),
      { recursive: true }
    );
    const toolCallSeqMap = new Map<string, number>();
    const store = new ChatEventLogStore({
      getCurrentSessionId: () => null,
      isCodeContext: () => false,
      getToolCallSeqMap: () => toolCallSeqMap,
      getToolCallSeqMapRebuilt: () => new Set(),
      getToolResultCallIds: () => new Set(),
      getToolCallNameMap: () => new Map(),
    });
    const scope = createExecutionScope(sessionId, 1);
    const start = await store.appendStreamEvent(
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId),
      { executionScope: scope }
    );
    expect(start.ok).toBe(true);

    advanceSessionEpoch(sessionId);
    const stale = await store.appendStreamEvent(
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'stop' }, sessionId),
      { executionScope: scope }
    );
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe('STALE_EXECUTION_COMMIT');
    const events = await store.getOrCreateEventLog(sessionId).read();
    expect(events.length).toBe(1);

    const freshScope = createExecutionScope(sessionId, 1);
    const fresh = await store.appendStreamEvent(
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'stop' }, sessionId),
      { executionScope: freshScope }
    );
    expect(fresh.ok).toBe(true);
    expect((await store.getOrCreateEventLog(sessionId).read()).length).toBe(2);
  });

  test('跨会话 executionScope 不能写入目标会话', async () => {
    const targetSession = nextSessionId();
    const otherSession = nextSessionId();
    mkdirSync(
      join(resolveDataDir(), 'sessions', resolveWorktreeHash(), targetSession),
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
    const otherScope = createExecutionScope(otherSession, 1);
    const denied = await store.appendStreamEvent(
      targetSession,
      ev('turn/start', { turn: 1 }, targetSession),
      { executionScope: otherScope }
    );
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('STALE_EXECUTION_COMMIT');
    expect((await store.getOrCreateEventLog(targetSession).read()).length).toBe(
      0
    );
  });

  test('活动作用域兜底未显式传 scope 的事件写入（消息持久化等路径）', async () => {
    const sessionId = nextSessionId();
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
    const scope = createExecutionScope(sessionId, 1);
    activateExecutionScope(scope);
    expect(getActiveExecutionScope(sessionId)).toBe(scope);

    const start = await store.appendStreamEvent(
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId)
    );
    expect(start.ok).toBe(true);

    advanceSessionEpoch(sessionId);
    const stale = await store.appendStreamEvent(
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'stop' }, sessionId)
    );
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe('STALE_EXECUTION_COMMIT');
    expect((await store.getOrCreateEventLog(sessionId).read()).length).toBe(1);

    deactivateExecutionScope(scope);
    expect(getActiveExecutionScope(sessionId)).toBeUndefined();
  });

  test('scoped host 激活并在释放后清理当前执行作用域', async () => {
    const sessionId = nextSessionId();
    const receivedOptions: Array<{ executionScope?: unknown }> = [];
    const fakeHost = {
      appendStreamEvent: async (
        _sid: string,
        _event: LiriEvent,
        options?: { executionScope?: unknown }
      ) => {
        receivedOptions.push(options ?? {});
        return { ok: true, tailSeq: 1 };
      },
    };
    const scoped = createScopedStreamHost(
      fakeHost as unknown as Parameters<typeof createScopedStreamHost>[0],
      sessionId
    );
    // 准备阶段（首个 appendStreamEvent 之前）也应已有活动作用域
    const preActive = getActiveExecutionScope(sessionId);
    expect(preActive).toBeDefined();
    const result = await scoped.host.appendStreamEvent(
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId)
    );
    expect(result).toMatchObject({ ok: true });
    const active = getActiveExecutionScope(sessionId);
    expect(active).toBeDefined();
    expect(receivedOptions[0]?.executionScope).toBe(active);

    scoped.dispose();
    expect(getActiveExecutionScope(sessionId)).toBeUndefined();
  });

  test('withActiveExecutionScope 在回调内激活并在正常/异常路径释放', async () => {
    const sessionId = nextSessionId();
    const scope = createExecutionScope(sessionId, 'send');
    const result = await withActiveExecutionScope(scope, () => {
      expect(getActiveExecutionScope(sessionId)).toBe(scope);
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(getActiveExecutionScope(sessionId)).toBeUndefined();

    await expect(
      withActiveExecutionScope(scope, () => {
        expect(getActiveExecutionScope(sessionId)).toBe(scope);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(getActiveExecutionScope(sessionId)).toBeUndefined();
  });

  test('作用域绑定 appender 自动携带 executionScope：推进 epoch 后旧流写入被拒绝', async () => {
    const sessionId = nextSessionId();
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
    const scopedAppend = createScopedStreamAppender((sid, event, options) =>
      store.appendStreamEvent(sid, event, options)
    );
    advanceSessionEpoch(sessionId);
    const start = await scopedAppend(
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId)
    );
    expect(start.ok).toBe(true);

    // 其他执行（切换/续跑）推进 epoch ⇒ 本执行后续提交自动拒绝
    advanceSessionEpoch(sessionId);
    const stale = await scopedAppend(
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'stop' }, sessionId)
    );
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe('STALE_EXECUTION_COMMIT');
    expect((await store.getOrCreateEventLog(sessionId).read()).length).toBe(1);
  });
});
