import { describe, expect, it, spyOn } from 'bun:test';

import { CommandLoaderRegistry } from '../../src/commands/loader/CommandLoader';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { getCommandParser } from '../../src/commands/parser/CommandParser';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command, CommandLoader } from '../../src/commands/types/index';

function makeCommand(
  name: string,
  loadedFrom: string,
  source?: Command['source']
): Command {
  return {
    type: 'action',
    name,
    description: `${name} from ${loadedFrom}`,
    loadedFrom,
    ...(source ? { source } : {}),
  };
}

function makeLoader(commands: Command[]): CommandLoader {
  return {
    loadCommands: async () => commands,
    getSource: () => 'test-loader',
  };
}

describe('CommandManager.initialize 冲突处理', () => {
  it('冲突被拒的命令不进入解析器且保留首个实现', async () => {
    const registry = new CommandRegistry();
    const loaderRegistry = new CommandLoaderRegistry();
    const first = makeCommand('deploy', 'builtin');
    const second = makeCommand('deploy', 'plugin', 'plugin');
    loaderRegistry.registerLoader(makeLoader([first, second]));

    const parser = getCommandParser();
    const registerSpy = spyOn(parser, 'registerCommand').mockImplementation(
      () => {}
    );
    try {
      const manager = new CommandManager(registry, loaderRegistry);
      await manager.initialize();

      expect(registry.getCommandCount()).toBe(1);
      expect(registry.getCommand('deploy')).toBe(first);
      expect(registerSpy).toHaveBeenCalledTimes(1);
      expect(registerSpy).toHaveBeenCalledWith(first);
    } finally {
      registerSpy.mockRestore();
    }
  });

  it('有效命令全部注册到 registry 与解析器', async () => {
    const registry = new CommandRegistry();
    const loaderRegistry = new CommandLoaderRegistry();
    const alpha = makeCommand('alpha', 'builtin');
    const beta = makeCommand('beta', 'builtin');
    loaderRegistry.registerLoader(makeLoader([alpha, beta]));

    const parser = getCommandParser();
    const registerSpy = spyOn(parser, 'registerCommand').mockImplementation(
      () => {}
    );
    try {
      const manager = new CommandManager(registry, loaderRegistry);
      await manager.initialize();

      expect(registry.getCommandCount()).toBe(2);
      expect(registerSpy).toHaveBeenCalledTimes(2);
    } finally {
      registerSpy.mockRestore();
    }
  });
});
