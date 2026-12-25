import { describe, expect, it } from 'bun:test';
import {
  createDefaultSessionProjectionRegistry,
  SessionProjectionRegistry,
} from '../../../packages/service/src/session/kernel/SessionProjectionRegistry';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(seq: number, type: string, data: unknown = {}): LiriEvent {
  return {
    type,
    seq,
    time: seq,
    sessionId: 's-reg',
    data,
  } as LiriEvent;
}

describe('SessionProjectionRegistry 通用投影注册表', () => {
  it('注册/查询/列表/派生自定义投影', () => {
    const registry = new SessionProjectionRegistry();
    registry.register({
      key: 'count',
      stateVersion: 1,
      derive: (events) => events.length,
    });
    expect(registry.has('count')).toBe(true);
    expect(registry.list()).toEqual([{ key: 'count', stateVersion: 1 }]);
    expect(
      registry.derive<number>('count', [ev(1, 'turn/start', { turn: 1 })])
    ).toBe(1);
    expect(() => registry.derive('missing', [])).toThrow();
  });

  it('拒绝重复 key、非法 key/stateVersion', () => {
    const registry = new SessionProjectionRegistry();
    const def = { key: 'ok', stateVersion: 1, derive: () => 1 };
    registry.register(def);
    expect(() => registry.register(def)).toThrow();
    expect(() =>
      registry.register({ key: '', stateVersion: 1, derive: () => 1 })
    ).toThrow();
    expect(() =>
      registry.register({ key: 'Bad Key', stateVersion: 1, derive: () => 1 })
    ).toThrow();
    expect(() =>
      registry.register({
        key: 'bad-version',
        stateVersion: 0,
        derive: () => 1,
      })
    ).toThrow();
  });

  it('默认注册表内置 stats / turnOutline，派生与既有投影一致', () => {
    const registry = createDefaultSessionProjectionRegistry();
    expect(registry.has('stats')).toBe(true);
    expect(registry.has('turnOutline')).toBe(true);
    expect(registry.list().map((p) => p.key)).toContain('stats');
    expect(registry.list().map((p) => p.key)).toContain('turnOutline');
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'request/start', { turn: 1, model: 'm' }),
      ev(3, 'request/end', { outcome: 'success', durationMs: 5 }),
      ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const stats = registry.derive<{ turns: number; llmRequests: number }>(
      'stats',
      events
    );
    expect(stats.turns).toBe(1);
    expect(stats.llmRequests).toBe(1);
    const outline = registry.derive<{ totalTurns: number }>(
      'turnOutline',
      events,
      { generation: 2 }
    );
    expect(outline.totalTurns).toBe(1);
  });
});
