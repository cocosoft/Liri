/**
 * CommandManager.initialize 失败向上传播回归（issue #2531）。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { getCommandParser } from '../../src/commands/parser/CommandParser';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';

describe('CommandManager.initialize 失败传播（issue #2531）', () => {
  it('loadAllCommands 抛错时 initialize 抛错且不吞掉', async () => {
    const registry = new CommandRegistry();
    const loaderRegistry = {
      loadAllCommands: async () => {
        throw new Error('boom');
      },
      getLoadStatus: () => ({ loaded: [], failed: [] }),
    } as never;
    const parser = getCommandParser();
    const parserSpy = spyOn(parser, 'registerCommand').mockImplementation(
      () => {}
    );
    try {
      const manager = new CommandManager(registry, loaderRegistry);
      await expect(manager.initialize()).rejects.toThrow('boom');
    } finally {
      parserSpy.mockRestore();
    }
  });
});
