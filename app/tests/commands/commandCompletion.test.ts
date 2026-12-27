import { describe, expect, it } from 'bun:test';

import { CommandCompletionManager } from '../../src/commands/completion/CommandCompletionManager';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import { commandLoaderRegistry } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

function makeCommand(name: string, overrides: Partial<Command> = {}): Command {
  return {
    type: 'action',
    name,
    description: `${name} test command`,
    ...overrides,
  };
}

describe('命令补全：输入解析', () => {
  it('命令后带空格进入参数补全（/advisor ）', () => {
    const completion = new CommandCompletionManager();
    const items = completion.getCompletions('/advisor ');

    expect(items.map((item) => item.value)).toEqual([
      'code',
      'performance',
      'security',
    ]);
  });

  it('已有参数补全不回归（/advisor c）', () => {
    const completion = new CommandCompletionManager();
    const items = completion.getCompletions('/advisor c');

    expect(items.map((item) => item.value)).toEqual([
      'code',
      'performance',
      'security',
    ]);
  });
});

describe('命令补全：生效别名过滤与去重', () => {
  it('CommandCompletionManager 不输出冲突被拒别名，且建议不重复', () => {
    const registry = new CommandRegistry();
    const status = makeCommand('status', {
      loadedFrom: 'builtin',
      aliases: ['st', 's'],
    });
    const other = makeCommand('other', {
      loadedFrom: 'builtin',
      aliases: ['s'],
    });
    expect(registry.register(status)).toBe(true);
    expect(registry.register(other)).toBe(true);

    const completion = new CommandCompletionManager(registry);
    const values = completion.getCompletions('/s').map((item) => item.value);

    expect(values).toEqual(['/status', '/st', '/s']);
  });

  it('CommandCompletionManager 对别名与命令名同值、重复声明去重', () => {
    const registry = new CommandRegistry();
    registry.register(
      makeCommand('status', {
        loadedFrom: 'builtin',
        aliases: ['status', 'st', 'st'],
      })
    );

    const completion = new CommandCompletionManager(registry);
    const values = completion.getCompletions('/st').map((item) => item.value);

    expect(values).toEqual(['/status', '/st']);
  });

  it('CommandManager.getCompletions 同样过滤失效别名并去重', () => {
    const registry = new CommandRegistry();
    const status = makeCommand('status', {
      loadedFrom: 'builtin',
      aliases: ['st', 's', 's'],
    });
    const other = makeCommand('other', {
      loadedFrom: 'builtin',
      aliases: ['s'],
    });
    registry.register(status);
    registry.register(other);

    const manager = new CommandManager(registry, commandLoaderRegistry);
    const values = manager.getCompletions('/s');

    expect(values).toEqual(['/status', '/st', '/s']);
  });
});
