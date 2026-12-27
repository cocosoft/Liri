import { describe, expect, it } from 'bun:test';

import {
  AdvancedCommandHistory,
  type HistoryEntry,
} from '../../src/commands/history/AdvancedCommandHistory';

function entry(command: string, timestamp: number): HistoryEntry {
  return {
    command,
    args: '',
    timestamp,
    success: true,
  };
}

describe('AdvancedCommandHistory.query 日期边界过滤', () => {
  it('toDate=0 显式过滤而非忽略', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(entry('one', 1));
    history.record(entry('two', 2));

    expect(history.query({ toDate: 0 })).toEqual([]);
  });

  it('fromDate=0 排除负时间戳并保留 0', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(entry('neg', -5));
    history.record(entry('zero', 0));
    history.record(entry('pos', 5));

    expect(
      history.query({ fromDate: 0, toDate: 5 }).map((e) => e.command)
    ).toEqual(['zero', 'pos']);
  });

  it('正常日期范围与未提供日期条件保持原行为', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(entry('ten', 10));
    history.record(entry('twenty', 20));

    expect(
      history.query({ fromDate: 10, toDate: 10 }).map((e) => e.command)
    ).toEqual(['ten']);
    expect(history.query({})).toHaveLength(2);
    expect(history.query({ fromDate: 15 }).map((e) => e.command)).toEqual([
      'twenty',
    ]);
    expect(history.query({ toDate: 15 }).map((e) => e.command)).toEqual([
      'ten',
    ]);
  });
});
