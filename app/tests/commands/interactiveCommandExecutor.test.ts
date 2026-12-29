/**
 * #1941：InteractiveCommandExecutor 使用真实存在的 getAllCommands()。
 */
import { describe, expect, it } from 'bun:test';
import { InteractiveCommandExecutor } from '../../src/commands/interactive/InteractiveCommandExecutor';

describe('#1941 InteractiveCommandExecutor', () => {
  it('completer 合并命令与历史建议且不抛 TypeError', () => {
    const fakeThis = {
      commandManager: {
        getAllCommands: () => [
          { name: 'help', description: 'help' },
          { name: 'status', description: 'status' },
        ],
      },
      historyManager: {
        getSuggestions: () => ['history-cmd'],
      },
      options: { maxSuggestions: 10 },
    };
    const completer = (
      InteractiveCommandExecutor.prototype as unknown as {
        completer: (
          this: unknown,
          line: string,
          cb: (err: unknown, result: [string[], string]) => void
        ) => void;
      }
    ).completer;
    let result: [string[], string] | undefined;
    expect(() =>
      completer.call(fakeThis, 'he', (_err, r) => {
        result = r;
      })
    ).not.toThrow();
    expect(result?.[0]).toContain('help');
  });

  it('showWelcome 遍历 getAllCommands 数组不抛错', () => {
    const fakeThis = {
      commandManager: {
        getAllCommands: () => [
          { name: 'help', description: 'Show help' },
          { name: 'status', description: 'Show status' },
        ],
      },
    };
    const showWelcome = (
      InteractiveCommandExecutor.prototype as unknown as {
        showWelcome: (this: unknown) => void;
      }
    ).showWelcome;
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      expect(() => showWelcome.call(fakeThis)).not.toThrow();
      expect(logs.join('\n')).toContain('help');
    } finally {
      console.log = orig;
    }
  });
});
