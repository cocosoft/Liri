import { describe, expect, it } from 'bun:test';

import {
  AdvancedCommandHistory,
  type HistoryEntry,
} from '../../src/commands/history/AdvancedCommandHistory';

function entry(command: string, timestamp: number): HistoryEntry {
  return { command, args: '', timestamp, success: true };
}

describe('AdvancedCommandHistory 边界处理', () => {
  it('maxEntries=0 时不保留任何记录', () => {
    const history = new AdvancedCommandHistory(0);
    history.record(entry('help', 1));

    expect(history.getTotalCount()).toBe(0);
    expect(history.query({})).toEqual([]);
  });

  it('非法 maxEntries（NaN）按 0 处理', () => {
    const history = new AdvancedCommandHistory(Number.NaN);
    history.record(entry('help', 1));

    expect(history.getTotalCount()).toBe(0);
  });

  it('query 的 limit <= 0 返回空数组', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(entry('a', 1));
    history.record(entry('b', 2));

    expect(history.query({}, -1, 0)).toEqual([]);
    expect(history.query({}, 0, 0)).toEqual([]);
    expect(history.query({}, Number.NaN, 0)).toEqual([]);
  });

  it('query 的负数/NaN offset 按 0 处理', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(entry('a', 1));
    history.record(entry('b', 2));

    expect(history.query({}, 1, -5)).toEqual([entry('a', 1)]);
    expect(history.query({}, 1, Number.NaN)).toEqual([entry('a', 1)]);
  });

  it('maxEntries=2 仍保留最近 2 条且正数分页正确', () => {
    const history = new AdvancedCommandHistory(2);
    history.record(entry('a', 1));
    history.record(entry('b', 2));
    history.record(entry('c', 3));

    expect(history.getTotalCount()).toBe(2);
    expect(history.query({})).toEqual([entry('b', 2), entry('c', 3)]);
    expect(history.query({}, 1, 1)).toEqual([entry('c', 3)]);
  });
});
