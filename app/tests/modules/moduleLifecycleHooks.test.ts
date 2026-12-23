/**
 * A4-0 模块生命周期钩子接线测试
 *
 * - ModuleRegistry.initialize 调用 initialize → onReady（顺序，失败隔离）
 * - ModuleRegistry.destroy 调用 destroy → onDestroy（失败隔离）
 * - MODULE_DEFINITIONS 的 mail/calendar 声明了 onReady/onDestroy（框架统一驱动）
 */
import { describe, expect, it } from 'bun:test';
import { ModuleRegistry } from '../../src/modules/ModuleRegistry';
import {
  ModuleCategory,
  type ModuleDefinition,
} from '../../src/modules/moduleTypes';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';

function makeDef(overrides: Partial<ModuleDefinition> = {}): ModuleDefinition {
  return {
    id: 'fake-module',
    name: 'fake-module',
    displayName: 'Fake',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: 'test',
    dependencies: [],
    optionalDependencies: [],
    ...overrides,
  };
}

describe('A4-0 模块生命周期钩子（ModuleRegistry）', () => {
  it('initialize 顺序：initialize → onReady；destroy 顺序：destroy → onDestroy', async () => {
    const registry = new ModuleRegistry();
    const order: string[] = [];
    registry.register(
      makeDef({
        id: 'hooked',
        initialize: async () => {
          order.push('initialize');
        },
        onReady: async () => {
          order.push('onReady');
        },
        destroy: async () => {
          order.push('destroy');
        },
        onDestroy: async () => {
          order.push('onDestroy');
        },
      })
    );

    await registry.initialize('hooked');
    expect(order).toEqual(['initialize', 'onReady']);

    await registry.destroy('hooked');
    expect(order).toEqual(['initialize', 'onReady', 'destroy', 'onDestroy']);
  });

  it('并发初始化共享依赖模块 ⇒ 只初始化/激活一次（单飞去重）', async () => {
    const registry = new ModuleRegistry();
    let sharedInitCount = 0;
    let sharedReadyCount = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.register(
      makeDef({
        id: 'shared',
        initialize: async () => {
          sharedInitCount += 1;
          await gate;
        },
        onReady: async () => {
          sharedReadyCount += 1;
        },
      })
    );
    registry.register(makeDef({ id: 'consumer-a', dependencies: ['shared'] }));
    registry.register(makeDef({ id: 'consumer-b', dependencies: ['shared'] }));

    const pA = registry.initialize('consumer-a');
    const pB = registry.initialize('consumer-b');
    await Promise.resolve();
    release();
    await Promise.all([pA, pB]);

    expect(sharedInitCount).toBe(1);
    expect(sharedReadyCount).toBe(1);
    expect(registry.getStatistics().initialized).toBe(3);
  });

  it('onReady / onDestroy 抛错被隔离：不阻断初始化与销毁', async () => {
    const registry = new ModuleRegistry();
    let initialized = false;
    let destroyed = false;
    registry.register(
      makeDef({
        id: 'failing-hooks',
        initialize: async () => {
          initialized = true;
        },
        onReady: async () => {
          throw new Error('onReady boom');
        },
        destroy: async () => {
          destroyed = true;
        },
        onDestroy: async () => {
          throw new Error('onDestroy boom');
        },
      })
    );

    await expect(registry.initialize('failing-hooks')).resolves.toBeUndefined();
    expect(initialized).toBe(true);
    expect(registry.getStatistics().initialized).toBe(1);

    await expect(registry.destroy('failing-hooks')).resolves.toBeUndefined();
    expect(destroyed).toBe(true);
    expect(registry.getStatistics().initialized).toBe(0);
  });

  it('doc / mail / calendar 定义声明 onReady 与 onDestroy（声明式生命周期接线）', () => {
    for (const id of ['doc', 'mail', 'calendar'] as const) {
      expect(typeof MODULE_DEFINITIONS[id]?.onReady).toBe('function');
      expect(typeof MODULE_DEFINITIONS[id]?.onDestroy).toBe('function');
    }
  });

  it('A4-2：注册时缓存统一生命周期描述符，可只读查询（副本不共享 Map）', () => {
    const registry = new ModuleRegistry();
    registry.register(
      makeDef({
        id: 'desc-module',
        onReady: async () => {},
      })
    );
    const descriptor = registry.getLifecycleDescriptor('desc-module');
    expect(descriptor?.id).toBe('desc-module');
    expect(typeof descriptor?.onReady).toBe('function');
    expect(registry.getLifecycleDescriptor('missing')).toBeUndefined();

    const all = registry.getLifecycleDescriptors();
    expect(all.has('desc-module')).toBe(true);
    all.delete('desc-module');
    expect(registry.getLifecycleDescriptor('desc-module')).toBeDefined();
  });
});
