// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * TurnRuntime —— 非流式/TAOR 回合边界的最小实现（2026-12-06，P1）。
 *
 * 锁定：编号 = 最大 turn + 1；`started=false` 时 `endTurn` 为 no-op；写入失败不阻断；
 * 停止原因 → `finishReason` 的口径（等待审批 ≠ 用户中止 ≠ 系统终止）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  beginTurn,
  endTurn,
  resolveTurnFinishReason,
  type TurnRuntimeHost,
} from '../../src/chat/services/turnRuntime';
import type { LiriEvent } from '@modules/session/types/events';
import {
  __resetTurnEndRegistry,
  hasTurnSuspended,
} from '../../src/chat/turnEndRegistry';

afterEach(() => {
  __resetTurnEndRegistry();
});

function makeHost(maxTurn = 4): {
  host: TurnRuntimeHost;
  events: LiriEvent[];
} {
  const events: LiriEvent[] = [];
  let tail = 100;
  const host: TurnRuntimeHost = {
    appendStreamEvent: async (_sid, event) => {
      tail += 1;
      events.push({ ...event, seq: tail } as LiriEvent);
      return { ok: true, tailSeq: tail };
    },
    getStreamMaxTurn: async () => maxTurn,
  };
  return { host, events };
}

describe('turnRuntime', () => {
  it('beginTurn：编号 = 最大 turn + 1，写入 turn/start', async () => {
    const { host, events } = makeHost(4);

    const handle = await beginTurn(host, 's1');

    expect(handle).toEqual({ turn: 5, started: true });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('turn/start');
    expect((events[0].data as { turn: number }).turn).toBe(5);
  });

  it('endTurn：按 handle 写 turn/end；未 started 则 no-op', async () => {
    const { host, events } = makeHost(4);

    await endTurn(
      host,
      's1',
      { turn: 0, started: false },
      { finishReason: 'stop' }
    );
    expect(events).toHaveLength(0);

    await endTurn(
      host,
      's1',
      { turn: 5, started: true },
      { finishReason: 'error', terminationReason: 'max_turns' }
    );
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('turn/end');
    expect(events[0].data).toMatchObject({
      turn: 5,
      finishReason: 'error',
      terminationReason: 'max_turns',
    });
  });

  it('L5：等待审批⇒endTurn 不写 turn/end，改写 session/suspension(suspended)', async () => {
    const { host, events } = makeHost(4);

    await endTurn(
      host,
      's1',
      { turn: 5, started: true },
      { finishReason: 'tool_use', terminationReason: 'awaiting_approval' }
    );

    expect(events.some((e) => e.type === 'turn/end')).toBe(false);
    const suspended = events.find((e) => e.type === 'session/suspension');
    expect(suspended?.data).toMatchObject({
      phase: 'suspended',
      turn: 5,
    });
    expect(hasTurnSuspended('s1', 5)).toBe(true);
  });

  it('P1-9：endTurn 的 turn/end 写入失败 ⇒ 抛错（不静默吞掉）', async () => {
    const host: TurnRuntimeHost = {
      appendStreamEvent: async () => ({
        ok: false,
        reason: 'STALE_EXECUTION_COMMIT',
        tailSeq: 0,
      }),
      getStreamMaxTurn: async () => 4,
    };

    await expect(
      endTurn(host, 's1', { turn: 5, started: true }, { finishReason: 'stop' })
    ).rejects.toThrow('关键会话事件写入失败');
  });

  it('P1-9：挂起事件写入失败 ⇒ 抛错且不提前登记挂起', async () => {
    const host: TurnRuntimeHost = {
      appendStreamEvent: async () => ({
        ok: false,
        reason: 'write-error',
        tailSeq: 0,
      }),
      getStreamMaxTurn: async () => 4,
    };

    await expect(
      endTurn(
        host,
        's1',
        { turn: 5, started: true },
        { finishReason: 'tool_use', terminationReason: 'awaiting_approval' }
      )
    ).rejects.toThrow('关键会话事件写入失败');
    expect(hasTurnSuspended('s1', 5)).toBe(false);
  });

  it('#1865：并发 beginTurn 串行分配不同 turn 号', async () => {
    const events: LiriEvent[] = [];
    let maxTurn = 4;
    const host: TurnRuntimeHost = {
      appendStreamEvent: async (_sid, event) => {
        // 拉长异步窗口，让两个 beginTurn 的读取/写入交错
        await new Promise((r) => setTimeout(r, 5));
        events.push({ ...event, seq: events.length + 1 } as LiriEvent);
        if (
          event.type === 'turn/start' &&
          typeof (event.data as { turn?: number }).turn === 'number'
        ) {
          maxTurn = Math.max(maxTurn, (event.data as { turn: number }).turn);
        }
        return { ok: true, tailSeq: events.length };
      },
      getStreamMaxTurn: async () => maxTurn,
    };

    const [a, b] = await Promise.all([
      beginTurn(host, 's1'),
      beginTurn(host, 's1'),
    ]);

    expect(a.started).toBe(true);
    expect(b.started).toBe(true);
    expect(a.turn).not.toBe(b.turn);
    expect([a.turn, b.turn].sort((x, y) => x - y)).toEqual([5, 6]);
    expect(
      events
        .filter((e) => e.type === 'turn/start')
        .map((e) => (e.data as { turn: number }).turn)
        .sort((x, y) => x - y)
    ).toEqual([5, 6]);
  });

  it('#1865：endTurn 遇到 duplicate-turn-end 按已闭合幂等处理不抛错', async () => {
    const host: TurnRuntimeHost = {
      appendStreamEvent: async () => ({
        ok: false,
        reason: 'duplicate-turn-end',
        tailSeq: 0,
      }),
      getStreamMaxTurn: async () => 4,
    };
    await expect(
      endTurn(host, 's1', { turn: 5, started: true }, { finishReason: 'stop' })
    ).resolves.toBeUndefined();
  });

  it('append 失败 ⇒ started=false（不阻断主流程）', async () => {
    const host: TurnRuntimeHost = {
      appendStreamEvent: async () => ({ ok: false, tailSeq: 0 }),
      getStreamMaxTurn: async () => 0,
    };

    expect(await beginTurn(host, 's1')).toEqual({ turn: 0, started: false });
  });

  it('append 抛错 ⇒ started=false（不阻断主流程）', async () => {
    const host: TurnRuntimeHost = {
      appendStreamEvent: async () => {
        throw new Error('disk full');
      },
      getStreamMaxTurn: async () => 3,
    };

    expect(await beginTurn(host, 's1')).toEqual({ turn: 0, started: false });
  });

  it('resolveTurnFinishReason：等待审批/用户中止/系统终止/正常', () => {
    expect(resolveTurnFinishReason('completed', 'awaiting_approval')).toBe(
      'tool_use'
    );
    expect(resolveTurnFinishReason('aborted', 'aborted')).toBe('canceled');
    // 2026-12-11（口径统一）：中止判据取 facet，`system_aborted` 即便 stopReason 仍是
    // completed 也不得记成正常完成（此前会落 'stop'）。
    expect(resolveTurnFinishReason('completed', 'system_aborted')).toBe(
      'canceled'
    );
    // 无原始原因时仍按粗粒度 stopReason 兜底
    expect(resolveTurnFinishReason('aborted')).toBe('canceled');
    // 方案 A（2026-12-11）+ P1-C4（用户裁定）：凡 facet `resumable` 的未完成原因 ⇒ stop
    // （轮次上限 / 预算耗尽 / 超时 / 空输出 都是"可直接回复继续"的收尾，不以 error 表达）。
    expect(resolveTurnFinishReason('max_turns', 'max_turns')).toBe('stop');
    expect(
      resolveTurnFinishReason('budget_exhausted', 'budget_exhausted')
    ).toBe('stop');
    expect(resolveTurnFinishReason('timeout', 'timeout')).toBe('stop');
    expect(resolveTurnFinishReason(undefined, 'empty_output')).toBe('stop');
    expect(resolveTurnFinishReason('circuit_breaker', 'circuit_breaker')).toBe(
      'error'
    );
    expect(resolveTurnFinishReason('completed', 'completed')).toBe('stop');
    expect(resolveTurnFinishReason(undefined, undefined)).toBe('stop');
  });

  it('2026-12-11：强制收敛 ⇒ stop（不是 error），且优先于 stopReason=max_turns', () => {
    for (const reason of [
      'exploration_fatigue',
      'explore_budget_exhausted',
      'read_reexplore',
    ] as const) {
      // TAOR 的 onMaxIterations() 会把 stopReason 置成 max_turns
      expect(resolveTurnFinishReason('max_turns', reason)).toBe('stop');
    }
    // 方案 A（2026-12-11）：真·轮次上限同样属「未完成但可续」⇒ stop（原口径为 error）
    expect(resolveTurnFinishReason('max_turns', 'max_turns')).toBe('stop');
  });
});
