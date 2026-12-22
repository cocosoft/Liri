/**
 * P2-1l —— S4「turn/start 写入」恢复最大 turn + 失败留痕契约测试（2026-10-10）。
 *
 * 依据：`.trae/specs/stream-message-flow-split.md` §5-P2-1l；实现见
 * `src/chat/orchestrator/streamMessageTurnStart.ts`。
 *
 * 锁定（P0-fix / P0-fix-2 事故防御）：
 * 1. turn 编号 = `max(事件日志恢复的最大 turn, 内存 toolRoundCount) + 1`（**重启后不重复**）；
 * 2. 追加 `turn/start`（`seq: 0` 交 append 原子分配）；
 * 3. 追加**失败不抛错** ⇒ 返回 `started=false`（调用方据此不置 `turnStarted`，下轮可重试）。
 */
import { describe, expect, it } from 'bun:test';

import { startStreamTurn } from '../../../src/chat/orchestrator/streamMessageTurnStart.js';
import type { ChatOrchestratorHost } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import type { EventLogQuery } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import {
  __resetSessionExecutionScopeForTests,
  activateExecutionScope,
  createExecutionScope,
  getActiveExecutionScope,
  isScopeCurrent,
} from '../../../src/chat/manager/sessionExecutionScope.js';

type AppendedEvent = {
  type?: string;
  seq?: number;
  sessionId?: string;
  data?: { turn?: number };
};

function fakeHost(opts: {
  persisted: number;
  toolRoundCount: number;
  reject?: boolean;
}) {
  const appended: Array<{ sessionId: string; ev: AppendedEvent }> = [];
  const host = {
    toolRoundCount: opts.toolRoundCount,
    getStreamMaxTurn: () => Promise.resolve(opts.persisted),
    appendStreamEvent: (sessionId: string, ev: AppendedEvent) => {
      appended.push({ sessionId, ev });
      return opts.reject
        ? Promise.reject(new Error('append failed'))
        : Promise.resolve({ ok: true });
    },
  } as unknown as ChatOrchestratorHost;
  return { host, appended };
}

const run = (opts: {
  persisted: number;
  toolRoundCount: number;
  reject?: boolean;
}) => {
  const { host, appended } = fakeHost(opts);
  return startStreamTurn({ host, sessionId: 's1' }).then((r) => ({
    r,
    appended,
  }));
};

describe('P2-1l S4 turn/start 写入 · 恢复最大 turn + 失败留痕', () => {
  it('持久化 turn 较大 ⇒ 用 `persisted + 1`，并带 `seq:0` 追加', async () => {
    const { r, appended } = await run({ persisted: 5, toolRoundCount: 2 });
    expect(r).toEqual({ started: true, turnNo: 6 });
    expect(appended).toHaveLength(1);
    expect(appended[0].sessionId).toBe('s1');
    expect(appended[0].ev).toMatchObject({
      type: 'turn/start',
      seq: 0,
      sessionId: 's1',
      data: { turn: 6 },
    });
  });

  it('内存计数器较大 ⇒ 用 `toolRoundCount + 1`（重启后 persisted 归零的兜底）', async () => {
    const { r } = await run({ persisted: 2, toolRoundCount: 7 });
    expect(r).toEqual({ started: true, turnNo: 8 });
  });

  it('两侧皆 0 ⇒ turn = 1', async () => {
    const { r } = await run({ persisted: 0, toolRoundCount: 0 });
    expect(r).toEqual({ started: true, turnNo: 1 });
  });

  it('推进 epoch 后立即激活新代次作用域，await 窗口内旧作用域不再被当作活动作用域', async () => {
    __resetSessionExecutionScopeForTests();
    const sessionId = 's-new-turn';
    const oldScope = createExecutionScope(sessionId, 1);
    activateExecutionScope(oldScope);
    let observedEpoch = -1;
    let observedCurrent = false;
    const host = {
      toolRoundCount: 0,
      getStreamMaxTurn: () => {
        const active = getActiveExecutionScope(sessionId);
        observedEpoch = active?.epoch ?? 0;
        observedCurrent = active ? isScopeCurrent(active) : false;
        return Promise.resolve(0);
      },
      appendStreamEvent: () => Promise.resolve({ ok: true }),
    } as unknown as ChatOrchestratorHost;

    const result = await startStreamTurn({ host, sessionId });

    expect(result).toEqual({ started: true, turnNo: 1 });
    expect(observedEpoch).toBeGreaterThan(oldScope.epoch);
    expect(observedCurrent).toBe(true);
    __resetSessionExecutionScopeForTests();
  });

  it('追加失败 ⇒ **不**抛错，返回 `started:false`（下轮可重试）', async () => {
    const { r, appended } = await run({
      persisted: 1,
      toolRoundCount: 1,
      reject: true,
    });
    expect(r).toEqual({ started: false, turnNo: 0 });
    expect(appended).toHaveLength(1); // 已尝试写入
  });
});

/** P0-1 / B15：带事件日志读/写面的宿主（用于回合所有权守卫回归） */
function eventHost(initial: LiriEvent[], opts: { failTurnEnd?: number } = {}) {
  const events = [...initial];
  const appended: LiriEvent[] = [];
  const host = {
    toolRoundCount: 0,
    getStreamMaxTurn: () =>
      Promise.resolve(
        events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) > 0
          ? Math.max(
              ...events
                .filter((e) => e.type === 'turn/start' || e.type === 'turn/end')
                .map((e) => Number((e.data as { turn?: number })?.turn ?? 0))
            )
          : 0
      ),
    readSessionEvents: (_sid: string, query: EventLogQuery) => {
      const from = query.fromSeq ?? 1;
      const limit = query.limit ?? 10_000;
      const types = query.types ? new Set(query.types) : null;
      return Promise.resolve(
        events
          .filter((e) => (e.seq ?? 0) >= from && (!types || types.has(e.type)))
          .slice(0, limit)
      );
    },
    appendStreamEvent: (_sid: string, event: LiriEvent) => {
      const data = event.data as { turn?: number };
      if (
        event.type === 'turn/end' &&
        opts.failTurnEnd !== undefined &&
        data.turn === opts.failTurnEnd
      ) {
        return Promise.resolve({ ok: false, reason: 'io_failed', tailSeq: 0 });
      }
      const nextSeq =
        events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1;
      const stored = { ...event, seq: nextSeq } as LiriEvent;
      events.push(stored);
      appended.push(stored);
      return Promise.resolve({ ok: true, tailSeq: nextSeq });
    },
  } as unknown as ChatOrchestratorHost;
  return { host, events, appended };
}

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    seq,
    time: 1_000 + seq,
    sessionId: 's1',
    data,
  } as unknown as LiriEvent;
}

describe('P0-1 回合所有权守卫：新 turn 分配前收口旧未闭合/挂起轮', () => {
  it('挂起轮存在 ⇒ 先写 abandoned/superseded 收口 + turn/end，再分配新 turn', async () => {
    const { host, appended } = eventHost([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 1,
        suspendedAtCallSeq: 1,
      }),
      ev(3, 'assistant/tool_call', { toolCallId: 'tc-1' }),
    ]);

    const r = await startStreamTurn({ host, sessionId: 's1' });

    expect(r).toEqual({ started: true, turnNo: 2, closedTurns: [1] });
    expect(appended.map((e) => e.type)).toEqual([
      'session/suspension',
      'turn/end',
      'turn/start',
    ]);
    expect(appended[0].data).toMatchObject({
      phase: 'abandoned',
      turn: 1,
      reason: 'superseded_by_user_input',
      terminationReason: 'superseded_by_user_input',
    });
    expect(appended[1].data).toEqual({
      turn: 1,
      finishReason: 'canceled',
      terminationReason: 'superseded_by_user_input',
    });
    expect(appended[2].data).toEqual({ turn: 2 });
  });

  it('多个未闭合轮（4 非挂起 + 16 挂起，中间 5 已闭合）⇒ 按 turn 升序收口后再开轮', async () => {
    const { host, appended } = eventHost([
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'turn/start', { turn: 5 }),
      ev(3, 'turn/end', {
        turn: 5,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
      ev(4, 'turn/start', { turn: 16 }),
      ev(5, 'session/suspension', { phase: 'suspended', turn: 16 }),
    ]);

    const r = await startStreamTurn({ host, sessionId: 's1' });

    expect(r).toEqual({ started: true, turnNo: 17, closedTurns: [4, 16] });
    expect(appended.map((e) => e.type)).toEqual([
      'turn/end',
      'session/suspension',
      'turn/end',
      'turn/start',
    ]);
    expect(appended[0].data).toEqual({
      turn: 4,
      finishReason: 'canceled',
      terminationReason: 'superseded_by_user_input',
    });
    expect(appended[2].data).toEqual({
      turn: 16,
      finishReason: 'canceled',
      terminationReason: 'superseded_by_user_input',
    });
    expect(appended[3].data).toEqual({ turn: 17 });
  });

  it('旧轮收口失败 ⇒ fail-closed 拒绝分配新 turn（不追加 turn/start）', async () => {
    const { host, appended } = eventHost(
      [
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'session/suspension', { phase: 'suspended', turn: 1 }),
      ],
      { failTurnEnd: 1 }
    );

    const r = await startStreamTurn({ host, sessionId: 's1' });

    expect(r).toEqual({ started: false, turnNo: 0 });
    expect(appended.some((e) => e.type === 'turn/start')).toBe(false);
  });
});
