import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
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
});
