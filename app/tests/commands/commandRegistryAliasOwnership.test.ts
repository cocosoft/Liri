import { beforeEach, describe, expect, it } from 'bun:test';

import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function makeCommand(name: string, overrides: Partial<Command> = {}): Command {
  return {
    type: 'action',
    name,
    description: `${name} test command`,
    ...overrides,
  };
}

describe('CommandRegistry 别名归属完整性', () => {
  let registry: CommandRegistry;

  beforeEach(() => {
    registry = new CommandRegistry();
  });

  it('命令名与已注册别名冲突 ⇒ 拒绝登记且保留原别名解析', () => {
    const status = makeCommand('status', {
      loadedFrom: 'builtin',
      aliases: ['st'],
    });
    const hijack = makeCommand('st', {
      loadedFrom: 'plugin',
      source: 'plugin',
    });

    expect(registry.register(status)).toBe(true);
    expect(registry.register(hijack)).toBe(false);
    expect(registry.getCommand('st')).toBe(status);
    expect(registry.getCommandCount()).toBe(1);
  });

  it('移除命令时不得误删其他命令的别名', () => {
    const status = makeCommand('status', {
      loadedFrom: 'builtin',
      aliases: ['s'],
    });
    const other = makeCommand('other', {
      loadedFrom: 'builtin',
      aliases: ['s'],
    });

    expect(registry.register(status)).toBe(true);
    expect(registry.register(other)).toBe(true);
    expect(registry.getCommand('s')).toBe(status);

    registry.removeCommand('other');

    expect(registry.getCommand('s')).toBe(status);
    expect(registry.getCommand('other')).toBeUndefined();
  });

  it('同一加载器热重载后清理旧别名并启用新别名', () => {
    const oldDeploy = makeCommand('deploy', {
      loadedFrom: 'builtin',
      aliases: ['dep', 'd'],
    });
    const newDeploy = makeCommand('deploy', {
      loadedFrom: 'builtin',
      aliases: ['deploy2'],
    });

    expect(registry.register(oldDeploy)).toBe(true);
    expect(registry.register(newDeploy)).toBe(true);

    expect(registry.getCommand('deploy')).toBe(newDeploy);
    expect(registry.getCommand('deploy2')).toBe(newDeploy);
    expect(registry.getCommand('dep')).toBeUndefined();
    expect(registry.getCommand('d')).toBeUndefined();
  });

  it('正常移除命令仍清理自己的别名，且不影响其他命令别名', () => {
    const status = makeCommand('status', {
      loadedFrom: 'builtin',
      aliases: ['st', 's'],
    });
    const other = makeCommand('other', {
      loadedFrom: 'builtin',
      aliases: ['ot'],
    });

    registry.register(status);
    registry.register(other);
    registry.removeCommand('status');

    expect(registry.getCommand('status')).toBeUndefined();
    expect(registry.getCommand('st')).toBeUndefined();
    expect(registry.getCommand('s')).toBeUndefined();
    expect(registry.getCommand('ot')).toBe(other);
  });
});
