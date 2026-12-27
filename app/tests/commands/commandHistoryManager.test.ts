import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CommandHistoryManager } from '../../src/commands/history/CommandHistoryManager';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeHistoryFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-history-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'command_history.json');
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

describe('CommandHistoryManager 历史文件结构校验', () => {
  it('非数组 JSON 文件按空历史处理且可继续追加', () => {
    const filePath = makeHistoryFile(JSON.stringify({ not: 'an array' }));
    const history = new CommandHistoryManager(filePath, 10);

    expect(history.getHistory()).toEqual([]);
    expect(() => history.addHistory('help', '', true)).not.toThrow();
    expect(history.getHistory()).toHaveLength(1);
    expect(history.getHistory()[0]?.command).toBe('help');
  });

  it('混合数组只保留合法条目，搜索不抛错', () => {
    const valid = {
      command: 'help',
      args: '',
      timestamp: 123,
      success: true,
    };
    const filePath = makeHistoryFile(
      JSON.stringify([
        valid,
        { command: 1 },
        null,
        { command: 'x', args: '', timestamp: null, success: 'yes' },
      ])
    );
    const history = new CommandHistoryManager(filePath, 10);

    expect(history.getHistory()).toEqual([valid]);
    expect(history.searchHistory('help')).toEqual([valid]);
    expect(history.searchHistory('x')).toEqual([]);
  });

  it('非法 JSON 文件保持既有空历史行为且可继续追加', () => {
    const filePath = makeHistoryFile('{invalid');
    const history = new CommandHistoryManager(filePath, 10);

    expect(history.getHistory()).toEqual([]);
    history.addHistory('status', '', false);
    expect(history.getHistory()).toHaveLength(1);
    expect(history.getHistory()[0]?.success).toBe(false);
  });

  it('合法数组原样保留', () => {
    const items = [
      { command: 'help', args: '', timestamp: 100, success: true },
      { command: 'status', args: '--json', timestamp: 200, success: false },
    ];
    const filePath = makeHistoryFile(JSON.stringify(items));
    const history = new CommandHistoryManager(filePath, 10);

    expect(history.getHistory()).toEqual(items);
    expect(history.searchHistory('status')).toEqual([items[1]]);
    expect(history.getCommandFrequency()).toEqual({ help: 1, status: 1 });
  });

  it('limit <= 0 返回空数组，正数 limit 仍返回最近 N 条', () => {
    const history = new CommandHistoryManager(makeHistoryFile('[]'), 10);
    history.addHistory('help', '', true);
    history.addHistory('status', '', true);

    expect(history.getHistory(0)).toEqual([]);
    expect(history.getHistory(-1)).toEqual([]);
    expect(history.getHistory(Number.NaN)).toEqual([]);
    expect(history.searchHistory('help', 0)).toEqual([]);
    expect(history.searchHistory('help', -2)).toEqual([]);
    expect(history.getHistory(1).map((item) => item.command)).toEqual([
      'status',
    ]);
    expect(
      history.searchHistory('help', 1).map((item) => item.command)
    ).toEqual(['help']);
  });

  it('maxHistorySize=0 时历史保持为空并落盘为空数组', () => {
    const filePath = makeHistoryFile('[]');
    const history = new CommandHistoryManager(filePath, 0);
    history.addHistory('help', '', true);

    expect(history.getHistory()).toEqual([]);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual([]);
  });

  it('maxHistorySize=2 仅保留最近 2 条', () => {
    const history = new CommandHistoryManager(makeHistoryFile('[]'), 2);
    history.addHistory('a', '', true);
    history.addHistory('b', '', true);
    history.addHistory('c', '', true);

    expect(history.getHistory().map((item) => item.command)).toEqual([
      'b',
      'c',
    ]);
  });

  it('加载时按 maxHistorySize 裁剪最近记录', () => {
    const items = [1, 2, 3, 4, 5].map((t) => ({
      command: `cmd${t}`,
      args: '',
      timestamp: t,
      success: true,
    }));
    const history = new CommandHistoryManager(
      makeHistoryFile(JSON.stringify(items)),
      2
    );

    expect(history.getHistory(10).map((item) => item.command)).toEqual([
      'cmd4',
      'cmd5',
    ]);
  });

  it('加载时 maxHistorySize=0 不保留旧记录', () => {
    const items = [{ command: 'old', args: '', timestamp: 1, success: true }];
    const history = new CommandHistoryManager(
      makeHistoryFile(JSON.stringify(items)),
      0
    );

    expect(history.getHistory()).toEqual([]);
  });

  it('加载记录数不超过上限时原样保留', () => {
    const items = [
      { command: 'a', args: '', timestamp: 1, success: true },
      { command: 'b', args: 'x', timestamp: 2, success: false },
    ];
    const history = new CommandHistoryManager(
      makeHistoryFile(JSON.stringify(items)),
      5
    );

    expect(history.getHistory()).toEqual(items);
  });
});
