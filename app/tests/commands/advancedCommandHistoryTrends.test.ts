import { describe, expect, it } from 'bun:test';

import {
  AdvancedCommandHistory,
  type HistoryEntry,
} from '../../src/commands/history/AdvancedCommandHistory';

function entry(timestamp: number): HistoryEntry {
  return {
    command: 'help',
    args: '',
    timestamp,
    success: true,
  };
}

describe('AdvancedCommandHistory.getTrends 参数归一', () => {
  it('无效 periodMs（NaN/负数/Infinity）返回空数组', () => {
    const history = new AdvancedCommandHistory(10);
    expect(history.getTrends(Number.NaN, 2)).toEqual([]);
    expect(history.getTrends(-1000, 2)).toEqual([]);
    expect(history.getTrends(Number.POSITIVE_INFINITY, 2)).toEqual([]);
  });

  it('小数 intervals 按向下取整处理', () => {
    const history = new AdvancedCommandHistory(10);
    expect(history.getTrends(1000, 2.9)).toHaveLength(2);
  });

  it('正常正数参数分桶并汇总条目数', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(entry(Date.now() - 1000));

    const trends = history.getTrends(60000, 3);
    expect(trends).toHaveLength(3);
    expect(trends.reduce((sum, trend) => sum + trend.totalCommands, 0)).toBe(1);
    expect(trends[trends.length - 1]?.totalCommands).toBe(1);
  });

  it('空历史保留长度与默认 successRate', () => {
    const history = new AdvancedCommandHistory(10);
    const trends = history.getTrends(1000, 2);
    expect(trends).toHaveLength(2);
    expect(
      trends.every(
        (trend) => trend.totalCommands === 0 && trend.successRate === 1
      )
    ).toBe(true);
  });
});
