/**
 * #1940：AdvancedCommandHistory 统计耗时数值健壮性。
 */
import { describe, expect, it } from 'bun:test';
import { AdvancedCommandHistory } from '../../src/commands/history/AdvancedCommandHistory';

describe('#1940 AdvancedCommandHistory duration 校验', () => {
  it('Infinity/负数/NaN 不污染 totalDuration/avgDuration', () => {
    const history = new AdvancedCommandHistory(10);
    history.record({
      command: 'a',
      args: '',
      timestamp: 1,
      success: true,
      duration: Number.POSITIVE_INFINITY,
    });
    history.record({
      command: 'a',
      args: '',
      timestamp: 2,
      success: true,
      duration: -5,
    });
    history.record({
      command: 'a',
      args: '',
      timestamp: 3,
      success: true,
      duration: Number.NaN,
    });
    history.record({
      command: 'a',
      args: '',
      timestamp: 4,
      success: true,
      duration: 8,
    });
    const stats = history.getStats('a')[0]!;
    expect(stats.totalDuration).toBe(8);
    expect(stats.avgDuration).toBe(2);
  });

  it('getTrends 分桶平均耗时同样只统计合法有限非负值', () => {
    const history = new AdvancedCommandHistory(10);
    const now = Date.now() - 1000;
    history.record({
      command: 'b',
      args: '',
      timestamp: now,
      success: true,
      duration: -10,
    });
    history.record({
      command: 'b',
      args: '',
      timestamp: now,
      success: true,
      duration: 4,
    });
    const trends = history.getTrends(60_000, 2);
    expect(trends[1]?.avgDuration).toBe(2);
  });
});
