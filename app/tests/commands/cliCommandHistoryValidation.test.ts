/**
 * #1968：CLI CommandHistory maxItems/getRecent/search 边界。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { CommandHistory } from '../../src/cli/history';

function tmpFile(): string {
  return join(tmpdir(), `cli-hist-${randomUUID().slice(0, 8)}.txt`);
}

describe('#1968 CLI CommandHistory 边界', () => {
  it('maxItems 0/负数/NaN 不保留历史', () => {
    for (const maxItems of [0, -1, Number.NaN]) {
      const file = tmpFile();
      const h = new CommandHistory({ historyFile: file, maxItems });
      h.add('a');
      h.add('b');
      expect(h.getHistory()).toEqual([]);
      rmSync(file, { force: true });
    }
  });

  it('getRecent 0/负数/NaN 返回 []，正数返回最近 N 条', () => {
    const file = tmpFile();
    try {
      const h = new CommandHistory({ historyFile: file, maxItems: 10 });
      h.add('a');
      h.add('b');
      expect(h.getRecent(0)).toEqual([]);
      expect(h.getRecent(-1)).toEqual([]);
      expect(h.getRecent(Number.NaN)).toEqual([]);
      expect(h.getRecent(1)).toEqual(['b']);
      expect(h.getRecent(2)).toEqual(['a', 'b']);
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('非法正则 search 不抛错返回 []，合法正则正常匹配', () => {
    const file = tmpFile();
    try {
      const h = new CommandHistory({ historyFile: file, maxItems: 10 });
      h.add('git status');
      h.add('bun test');
      expect(() => h.search('[')).not.toThrow();
      expect(h.search('[')).toEqual([]);
      expect(h.search('git')).toEqual(['git status']);
    } finally {
      rmSync(file, { force: true });
    }
  });
});
