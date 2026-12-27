import { describe, expect, it } from 'bun:test';

import { CommandLoaderRegistry } from '../../src/commands/loader/CommandLoader';
import type { Command, CommandLoader } from '../../src/commands/types/index';

function makeCommand(name: string, loadedFrom: string): Command {
  return {
    type: 'action',
    name,
    description: name,
    loadedFrom,
  };
}

describe('CommandLoaderRegistry 已加载状态', () => {
  it('加载成功后记录 loaded 命令名', async () => {
    const registry = new CommandLoaderRegistry();
    registry.registerLoader({
      loadCommands: async () => [
        makeCommand('alpha', 'loader'),
        makeCommand('beta', 'loader'),
      ],
      getSource: () => 'loader',
    } as CommandLoader);

    await registry.loadAllCommandsWithResult();
    expect(registry.getLoadStatus().loaded).toEqual(['alpha', 'beta']);
  });

  it('失败后恢复成功更新 loaded 并清空 failed', async () => {
    let shouldFail = true;
    const registry = new CommandLoaderRegistry();
    registry.registerLoader({
      loadCommands: async () => {
        if (shouldFail) throw new Error('boom');
        return [makeCommand('recovered', 'flaky')];
      },
      getSource: () => 'flaky',
    } as CommandLoader);

    await registry.loadAllCommandsWithResult();
    expect(registry.getLoadStatus().loaded).toEqual([]);
    expect(registry.getLoadStatus().failed).toHaveLength(1);

    shouldFail = false;
    await registry.loadAllCommandsWithResult();
    expect(registry.getLoadStatus().loaded).toEqual(['recovered']);
    expect(registry.getLoadStatus().failed).toEqual([]);
  });

  it('返回的 loaded 数组与内部状态隔离', async () => {
    const registry = new CommandLoaderRegistry();
    registry.registerLoader({
      loadCommands: async () => [makeCommand('alpha', 'loader')],
      getSource: () => 'loader',
    } as CommandLoader);

    await registry.loadAllCommandsWithResult();
    const status = registry.getLoadStatus();
    status.loaded.push('injected');
    expect(registry.getLoadStatus().loaded).toEqual(['alpha']);
  });

  it('多加载器成功命令名汇总正确', async () => {
    const registry = new CommandLoaderRegistry();
    registry.registerLoader({
      loadCommands: async () => [makeCommand('a', 'loader-a')],
      getSource: () => 'loader-a',
    } as CommandLoader);
    registry.registerLoader({
      loadCommands: async () => [makeCommand('b', 'loader-b')],
      getSource: () => 'loader-b',
    } as CommandLoader);

    await registry.loadAllCommandsWithResult();
    expect([...registry.getLoadStatus().loaded].sort()).toEqual(['a', 'b']);
  });
});
