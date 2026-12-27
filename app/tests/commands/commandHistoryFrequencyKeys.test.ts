import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { CommandHistoryManager } from '../../src/commands/history/CommandHistoryManager';

function makeHistory(): {
  history: CommandHistoryManager;
  cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'cmd-history-freq-'));
  const history = new CommandHistoryManager(
    path.join(dir, 'command_history.json'),
    20
  );
  return {
    history,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('CommandHistoryManager 命令频率原型键', () => {
  it('constructor/toString/hasOwnProperty/__proto__ 命令计数正确且为自有属性', () => {
    const { history, cleanup } = makeHistory();
    try {
      history.addHistory('constructor', '', true);
      history.addHistory('constructor', '', true);
      history.addHistory('toString', '', true);
      history.addHistory('hasOwnProperty', '', true);
      history.addHistory('__proto__', '', true);

      const frequency = history.getCommandFrequency();
      for (const key of [
        'constructor',
        'toString',
        'hasOwnProperty',
        '__proto__',
      ]) {
        expect(Object.prototype.hasOwnProperty.call(frequency, key)).toBe(true);
      }
      expect(frequency['constructor']).toBe(2);
      expect(frequency['toString']).toBe(1);
      expect(frequency['hasOwnProperty']).toBe(1);
      expect(frequency['__proto__']).toBe(1);
      expect(Object.keys(frequency).sort()).toEqual([
        '__proto__',
        'constructor',
        'hasOwnProperty',
        'toString',
      ]);
      expect(() => JSON.stringify(frequency)).not.toThrow();
    } finally {
      cleanup();
    }
  });

  it('普通命令计数保持原行为', () => {
    const { history, cleanup } = makeHistory();
    try {
      history.addHistory('help', '', true);
      history.addHistory('status', '--json', false);
      expect(history.getCommandFrequency()).toEqual({
        help: 1,
        status: 1,
      });
    } finally {
      cleanup();
    }
  });

  it('空历史返回空对象', () => {
    const { history, cleanup } = makeHistory();
    try {
      expect(history.getCommandFrequency()).toEqual({});
    } finally {
      cleanup();
    }
  });
});
