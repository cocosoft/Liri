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

describe('CommandLoaderRegistry 加载状态恢复', () => {
  it('加载器恢复成功后清除历史失败状态', async () => {
    let shouldFail = true;
    const loader: CommandLoader = {
      loadCommands: async () => {
        if (shouldFail) throw new Error('boom');
        return [makeCommand('recovered', 'flaky')];
      },
      getSource: () => 'flaky-loader',
    };
    const registry = new CommandLoaderRegistry();
    registry.registerLoader(loader);

    const first = await registry.loadAllCommandsWithResult();
    expect(first.errors).toHaveLength(1);
    expect(registry.getLoadStatus().failed).toEqual([
      { name: 'flaky-loader', error: 'boom' },
    ]);

    shouldFail = false;
    const second = await registry.loadAllCommandsWithResult();
    expect(second.errors).toEqual([]);
    expect(second.commands.map((c) => c.name)).toEqual(['recovered']);
    expect(registry.getLoadStatus().failed).toEqual([]);
  });

  it('多加载器仅失败项报告，恢复后清空', async () => {
    let failA = true;
    const loaderA: CommandLoader = {
      loadCommands: async () => {
        if (failA) throw new Error('a failed');
        return [makeCommand('a', 'loader-a')];
      },
      getSource: () => 'loader-a',
    };
    const loaderB: CommandLoader = {
      loadCommands: async () => [makeCommand('b', 'loader-b')],
      getSource: () => 'loader-b',
    };
    const registry = new CommandLoaderRegistry();
    registry.registerLoader(loaderA);
    registry.registerLoader(loaderB);

    const first = await registry.loadAllCommandsWithResult();
    expect(first.errors.map((e) => e.name)).toEqual(['loader-a']);
    expect(registry.getLoadStatus().failed.map((e) => e.name)).toEqual([
      'loader-a',
    ]);

    failA = false;
    const second = await registry.loadAllCommandsWithResult();
    expect(second.errors).toEqual([]);
    expect(registry.getLoadStatus().failed).toEqual([]);
    expect(second.commands.map((c) => c.name).sort()).toEqual(['a', 'b']);
  });

  it('持续失败仍保留失败状态', async () => {
    const loader: CommandLoader = {
      loadCommands: async () => {
        throw new Error('still bad');
      },
      getSource: () => 'persistent-loader',
    };
    const registry = new CommandLoaderRegistry();
    registry.registerLoader(loader);

    await registry.loadAllCommandsWithResult();
    expect(registry.getLoadStatus().failed).toEqual([
      { name: 'persistent-loader', error: 'still bad' },
    ]);
    const second = await registry.loadAllCommandsWithResult();
    expect(second.errors).toEqual([
      { name: 'persistent-loader', error: 'still bad' },
    ]);
    expect(registry.getLoadStatus().failed).toEqual([
      { name: 'persistent-loader', error: 'still bad' },
    ]);
  });
});
