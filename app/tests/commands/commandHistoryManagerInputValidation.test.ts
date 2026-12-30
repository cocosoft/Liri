/**
 * CommandHistoryManager.addHistory 入参运行时校验回归（issue #2508）。
 */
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
  const dir = mkdtempSync(join(tmpdir(), 'cmd-history-validation-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'command_history.json');
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

describe('CommandHistoryManager.addHistory 入参校验（issue #2508）', () => {
  it('非法 command/args/success 不写入内存与文件，搜索不抛错', () => {
    const filePath = makeHistoryFile('[]');
    const history = new CommandHistoryManager(filePath, 10);

    history.addHistory(123 as never, null as never, 'yes' as never);
    history.addHistory('ok', {} as never, true);
    history.addHistory('ok', '', 1 as never);

    expect(history.getHistory()).toEqual([]);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual([]);
    expect(() => history.searchHistory('anything')).not.toThrow();
  });

  it('合法条目正常写入、查询并持久化后重新加载', () => {
    const filePath = makeHistoryFile('[]');
    const history = new CommandHistoryManager(filePath, 10);
    history.addHistory('help', '', true);
    history.addHistory('status', '--json', false);

    expect(history.getHistory().map((i) => i.command)).toEqual([
      'help',
      'status',
    ]);
    expect(history.searchHistory('status')).toHaveLength(1);

    const reloaded = new CommandHistoryManager(filePath, 10);
    expect(reloaded.getHistory().map((i) => i.command)).toEqual([
      'help',
      'status',
    ]);
  });
});
