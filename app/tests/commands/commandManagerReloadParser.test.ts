import { describe, expect, it } from 'bun:test';

import { CommandLoaderRegistry } from '../../src/commands/loader/CommandLoader';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { getCommandParser } from '../../src/commands/parser/CommandParser';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command, CommandLoader } from '../../src/commands/types/index';

function makeCommand(name: string): Command {
  return {
    type: 'action',
    name,
    description: '',
    loadedFrom: 'builtin',
  };
}

describe('CommandManager.reloadCommands 解析器清理', () => {
  it('重载后旧命令从解析器移除并注册新命令', async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const nameA = `reload_probe_a_${suffix}`;
    const nameB = `reload_probe_b_${suffix}`;
    const nameC = `reload_probe_c_${suffix}`;
    const ownedNames = new Set([nameA, nameB, nameC]);

    const parser = getCommandParser();
    const cleanupParser = () => {
      const program = parser.getProgram() as unknown as {
        commands?: Array<{ name?: () => string }>;
      };
      if (Array.isArray(program.commands)) {
        program.commands = program.commands.filter(
          (cmd) => !ownedNames.has(cmd.name?.() ?? '')
        );
      }
    };

    try {
      const current = { commands: [makeCommand(nameA)] };
      const loader: CommandLoader = {
        loadCommands: async () => current.commands,
        getSource: () => 'reload-test-loader',
      };
      const loaderRegistry = new CommandLoaderRegistry();
      loaderRegistry.registerLoader(loader);
      const registry = new CommandRegistry();
      const manager = new CommandManager(registry, loaderRegistry);

      await manager.initialize();
      expect(parser.generateHelp()).toContain(nameA);

      current.commands = [makeCommand(nameB)];
      await manager.reloadCommands();

      const helpAfterReload = parser.generateHelp();
      expect(helpAfterReload).not.toContain(nameA);
      expect(helpAfterReload).toContain(nameB);
      expect(registry.getCommandCount()).toBe(1);
      expect(registry.getAllCommands().map((cmd) => cmd.name)).toEqual([nameB]);

      const clearFn = (parser as unknown as { clearCommands?: () => void })
        .clearCommands;
      expect(typeof clearFn).toBe('function');
      clearFn!.call(parser);

      parser.registerCommand(makeCommand(nameC));
      expect(parser.generateHelp()).toContain(nameC);
    } finally {
      cleanupParser();
    }
  });
});
