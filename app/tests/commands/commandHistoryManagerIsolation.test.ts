import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { CommandHistoryManager } from '../../src/commands/history/CommandHistoryManager';

function makeHistory(): {
  history: CommandHistoryManager;
  file: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'cmd-history-iso-'));
  const file = path.join(dir, 'command_history.json');
  const history = new CommandHistoryManager(file, 10);
  return {
    history,
    file,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('CommandHistoryManager 历史条目引用隔离', () => {
  it('修改 getHistory/getRecentCommand 返回值不影响内部历史', () => {
    const { history, cleanup } = makeHistory();
    try {
      history.addHistory('help', '', true);

      const recent = history.getRecentCommand()!;
      recent.command = 'hacked';
      expect(history.getHistory()[0].command).toBe('help');

      const list = history.getHistory();
      list[0].args = 'tampered';
      expect(history.getRecentCommand()?.args).toBe('');
    } finally {
      cleanup();
    }
  });

  it('修改 searchHistory 返回值不影响内部历史', () => {
    const { history, cleanup } = makeHistory();
    try {
      history.addHistory('help', '', true);

      const searched = history.searchHistory('help');
      searched[0].command = 'hacked';
      searched[0].args = 'tampered';

      expect(history.searchHistory('help')).toHaveLength(1);
      expect(history.getHistory()[0].command).toBe('help');
      expect(history.getHistory()[0].args).toBe('');
    } finally {
      cleanup();
    }
  });

  it('修改返回值后持久化内容仍为原始记录', () => {
    const { history, file, cleanup } = makeHistory();
    try {
      history.addHistory('help', '', true);
      const recent = history.getRecentCommand()!;
      recent.command = 'hacked';

      history.addHistory('status', '', true);
      const persisted = JSON.parse(readFileSync(file, 'utf8')) as Array<{
        command: string;
      }>;
      expect(persisted[0].command).toBe('help');
    } finally {
      cleanup();
    }
  });

  it('空历史 getRecentCommand 仍返回 undefined', () => {
    const { history, cleanup } = makeHistory();
    try {
      expect(history.getRecentCommand()).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});
