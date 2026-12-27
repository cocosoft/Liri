import { describe, expect, it } from 'bun:test';

import {
  AdvancedCommandHistory,
  type HistoryEntry,
} from '../../src/commands/history/AdvancedCommandHistory';

function makeEntry(): HistoryEntry {
  return {
    command: 'help',
    args: '',
    timestamp: 100,
    success: true,
    tags: ['a'],
  };
}

describe('AdvancedCommandHistory 引用隔离', () => {
  it('record 后修改入参对象与 tags 不影响内部历史', () => {
    const history = new AdvancedCommandHistory(10);
    const entry = makeEntry();
    history.record(entry);

    entry.command = 'hacked';
    entry.tags!.push('b');

    expect(history.query({})).toEqual([makeEntry()]);
  });

  it('修改 query 返回值与其 tags 不影响后续查询', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(makeEntry());

    const results = history.query({});
    results[0].command = 'mutated';
    results[0].tags!.push('b');

    expect(history.query({})).toEqual([makeEntry()]);
  });

  it('修改 getFavorites 返回值不影响后续读取', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(makeEntry());
    history.toggleFavorite('help');

    const favorites = history.getFavorites();
    favorites[0].command = 'mutated';
    favorites[0].tags!.push('b');

    expect(history.getFavorites()).toEqual([makeEntry()]);
  });

  it('修改 getReplaySequence 返回值不影响后续读取', () => {
    const history = new AdvancedCommandHistory(10);
    history.record(makeEntry());

    const replay = history.getReplaySequence(0, 200);
    replay[0].command = 'mutated';
    replay[0].tags!.push('b');

    expect(history.getReplaySequence(0, 200)).toEqual([makeEntry()]);
  });
});
