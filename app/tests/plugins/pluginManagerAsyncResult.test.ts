/**
 * PluginManager 异步结果回归（issue #2245）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  PluginManager,
  setPluginSystem,
} from '@openliri/plugins/managers/PluginManager';

afterEach(() => {
  setPluginSystem(null as never);
});

describe('PluginManager 异步结果（issue #2245）', () => {
  test('loader 返回 success:false 时 enable/disable/uninstall 返回 false', async () => {
    setPluginSystem({
      loadPlugin: async () => ({ success: false }),
      getLoader: () => ({
        getAllPlugins: () => [],
        getPlugin: () => undefined,
        activatePlugin: async () => ({ success: false }),
        deactivatePlugin: async () => ({ success: false }),
        unloadPlugin: async () => ({ success: false }),
      }),
    } as never);
    const manager = PluginManager.getInstance();
    expect(await manager.enablePlugin('p')).toBe(false);
    expect(await manager.disablePlugin('p')).toBe(false);
    expect(await manager.uninstallPlugin('p')).toBe(false);
  });

  test('reload 串行等待停用/卸载/加载/启用', async () => {
    const order: string[] = [];
    setPluginSystem({
      loadPlugin: async (id: string) => {
        order.push(`load:${id}`);
        return { success: true, plugin: { id } };
      },
      getLoader: () => ({
        getAllPlugins: () => [],
        getPlugin: () => ({ id: 'p', state: 'activated' }),
        activatePlugin: async (id: string) => {
          order.push(`enable:${id}`);
          return { success: true };
        },
        deactivatePlugin: async (id: string) => {
          order.push(`disable:${id}`);
          return { success: true };
        },
        unloadPlugin: async (id: string) => {
          order.push(`unload:${id}`);
          return { success: true };
        },
      }),
    } as never);
    const manager = PluginManager.getInstance();
    await manager.reloadPlugin('p');
    expect(order).toEqual(['disable:p', 'unload:p', 'load:p', 'enable:p']);
  });
});
