/**
 * #1942：EnhancedCommandHistory limit 边界归一。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { EnhancedCommandHistory } from '../../src/commands/history/EnhancedCommandHistory';

function makeHistory(): EnhancedCommandHistory {
  return new EnhancedCommandHistory(
    join(tmpdir(), `enh-limit-${randomUUID().slice(0, 8)}.json`),
    10
  );
}

describe('#1942 EnhancedCommandHistory limit 归一', () => {
  it('getSuggestions 0/负数/NaN 返回 []，正数按前缀去重截断', () => {
    const h = makeHistory();
    h.addHistory('help', '', true);
    h.addHistory('status', '', true);
    expect(h.getSuggestions('h', 0)).toEqual([]);
    expect(h.getSuggestions('h', -1)).toEqual([]);
    expect(h.getSuggestions('h', Number.NaN)).toEqual([]);
    expect(h.getSuggestions('h', 1)).toEqual(['help']);
    expect(h.getSuggestions('HELP', 5)).toEqual(['help']);
  });

  it('getFrequentCommands 0/负数/NaN 返回 []，正数按频率排序截断', () => {
    const h = makeHistory();
    h.addHistory('help', '', true);
    h.addHistory('help', '', true);
    h.addHistory('status', '', true);
    expect(h.getFrequentCommands(0)).toEqual([]);
    expect(h.getFrequentCommands(-1)).toEqual([]);
    expect(h.getFrequentCommands(Number.NaN)).toEqual([]);
    expect(h.getFrequentCommands(1)).toEqual([{ command: 'help', count: 2 }]);
  });
});
