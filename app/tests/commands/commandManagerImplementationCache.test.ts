/**
 * #1919：CommandManager 实现缓存按命令实例，同名同源重新注册后执行新实现。
 */
import { describe, expect, it } from 'bun:test';
import { CommandLoaderRegistry } from '../../src/commands/loader/CommandLoader';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function makeCommand(
  value: string,
  name = 'demo',
  onLoad?: () => void
): Command {
  return {
    type: 'action',
    name,
    description: 'demo',
    loadedFrom: 'builtin',
    load: async () => {
      onLoad?.();
      return {
        execute: async () => ({ success: true, data: value }),
      };
    },
  };
}

describe('#1919 CommandManager 实现缓存一致性', () => {
  it('同源同名覆盖后执行新实现', async () => {
    const registry = new CommandRegistry();
    const manager = new CommandManager(registry, new CommandLoaderRegistry());

    registry.register(makeCommand('old'));
    expect((await manager.executeCommand('demo', '', {})).data).toBe('old');

    registry.register(makeCommand('new'));
    expect((await manager.executeCommand('demo', '', {})).data).toBe('new');
  });

  it('同一命令实例连续执行复用缓存；clearCache 后重新加载', async () => {
    const registry = new CommandRegistry();
    const manager = new CommandManager(registry, new CommandLoaderRegistry());
    let loads = 0;
    registry.register(makeCommand('cached', 'c', () => (loads += 1)));

    await manager.executeCommand('c', '', {});
    await manager.executeCommand('c', '', {});
    expect(loads).toBe(1);

    manager.clearCache();
    await manager.executeCommand('c', '', {});
    expect(loads).toBe(2);
  });
});
