/**
 * INV-EC-C3 / S2-b-1：审批挂起快照表（进程内）的单测。
 *
 * 锁四条契约：
 *  ① `take` 原子取走（并发/多卡只能命中一次）；
 *  ② TTL 过期即失效；
 *  ③ 单会话只保留 1 份（新覆盖旧）；
 *  ④ 全局上限按 LRU 淘汰最旧。
 */
import { describe, expect, it } from 'bun:test';
import {
  SUSPENSION_MAX_ENTRIES,
  SUSPENSION_TTL_MS,
  SessionSuspensionRegistry,
  type SuspendedCallContext,
} from '../../src/chat/services/SessionSuspensionRegistry';

function ctx(sessionId: string, createdAt = 0): SuspendedCallContext {
  return {
    sessionId,
    turn: 3,
    suspendedAtCallSeq: 42,
    pendingCallIds: ['call_1'],
    apiMessages: [],
    apiMessagesHash: 'hash-test',
    toolTurnCount: 1,
    createdAt,
  };
}

function harness() {
  let clock = 1_000_000;
  const registry = new SessionSuspensionRegistry(() => clock);
  return {
    registry,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe('SessionSuspensionRegistry', () => {
  it('take 原子取走：命中一次后再取为空', () => {
    const { registry } = harness();
    registry.save(ctx('s1', 1_000_000));

    expect(registry.take('s1')?.suspendedAtCallSeq).toBe(42);
    expect(registry.take('s1')).toBeUndefined();
    expect(registry.size()).toBe(0);
  });

  it('TTL 过期即失效', () => {
    const { registry, advance } = harness();
    registry.save(ctx('s1', 1_000_000));

    advance(SUSPENSION_TTL_MS + 1);

    expect(registry.peek('s1')).toBeUndefined();
    expect(registry.size()).toBe(0);
  });

  it('单会话覆盖：保留 1 份并标记 replaced', () => {
    const { registry } = harness();
    const first = registry.save(ctx('s1', 1_000_000));
    const second = registry.save({
      ...ctx('s1', 1_000_000),
      suspendedAtCallSeq: 99,
    });

    expect(first.replaced).toBe(false);
    expect(second.replaced).toBe(true);
    expect(registry.size()).toBe(1);
    expect(registry.peek('s1')?.suspendedAtCallSeq).toBe(99);
  });

  it('全局上限：第 N+1 份淘汰最旧（LRU）', () => {
    const { registry } = harness();
    for (let i = 0; i < SUSPENSION_MAX_ENTRIES; i++) {
      registry.save(ctx(`s${i}`, 1_000_000));
    }
    const outcome = registry.save(ctx('overflow', 1_000_000));

    expect(outcome.evicted).toEqual(['s0']);
    expect(registry.size()).toBe(SUSPENSION_MAX_ENTRIES);
    expect(registry.peek('s0')).toBeUndefined();
    expect(registry.peek('overflow')).toBeDefined();
  });

  it('clear 主动清理', () => {
    const { registry } = harness();
    registry.save(ctx('s1', 1_000_000));

    expect(registry.clear('s1')).toBe(true);
    expect(registry.clear('s1')).toBe(false);
    expect(registry.peek('s1')).toBeUndefined();
  });

  it('挂起点 seq 旁路：取走即删，0/负数不记', () => {
    const { registry } = harness();
    registry.recordSuspendSeq('s1', 42);
    expect(registry.takeSuspendSeq('s1')).toBe(42);
    expect(registry.takeSuspendSeq('s1')).toBeUndefined();

    registry.recordSuspendSeq('s2', 0);
    expect(registry.takeSuspendSeq('s2')).toBeUndefined();
  });

  it('clear / clearAll 同步清理挂起点旁路', () => {
    const { registry } = harness();
    registry.recordSuspendSeq('s1', 7);
    registry.clear('s1');
    expect(registry.takeSuspendSeq('s1')).toBeUndefined();

    registry.recordSuspendSeq('s2', 8);
    registry.clearAll();
    expect(registry.takeSuspendSeq('s2')).toBeUndefined();
  });
});
