/**
 * A6-4-1 内置模块插件适配器测试
 *
 * 锁定：
 * - 统一生命周期描述符 → SDK Plugin 的元数据/依赖/服务声明映射（拷贝不共享引用）；
 * - 生命周期映射：onReady → activate、onDispose → context.onDispose、onDestroy → destroy；
 * - onLoad 不接线；兼容字段 initialize/destroy 不进入新契约；
 * - 70 个模块全部可投影且顺序遵循唯一顺序 manifest。
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';
import { resetKernelServiceRegistry } from '@openliri/plugins/api/KernelServiceRegistry';
import {
  toBuiltinModulePlugin,
  type BuiltinModuleDescriptor,
} from '@openliri/plugins/core/BuiltinModulePluginAdapter';
import { createPlugin } from '@modules/plugin-sdk';
import {
  createBuiltinModulePlugins,
  toBuiltinModuleDescriptor,
} from '../../src/modules/builtinModulePlugins';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
} from '../../src/modules/ModuleDefinitions';

const stubPorts: PluginHostPorts = {
  bundled: { scan: () => [] },
  skillsFallback: {
    createFallbackLoader: () => () => undefined,
    attachPluginRegistry: () => {},
  },
  python: {
    create: async () => {
      throw new Error('python runtime not used in this test');
    },
    resolveConfig: () => null,
  },
};

function makeDescriptor(
  overrides: Partial<BuiltinModuleDescriptor> = {}
): BuiltinModuleDescriptor {
  return {
    id: 'demo-module',
    displayName: 'Demo Module',
    version: '1.2.3',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
    ...overrides,
  };
}

describe('A6-4-1 内置模块插件适配器（纯映射）', () => {
  it('映射元数据、依赖与服务声明（数组拷贝，不共享引用）', () => {
    const descriptor = makeDescriptor({
      description: '演示模块',
      category: 'office',
      inject: ['kernel.configManager'],
      injectOptional: ['kernel.eventSystem'],
      provides: ['plugin.demo.api'],
    });

    const plugin = toBuiltinModulePlugin(descriptor);

    expect(plugin.id).toBe('demo-module');
    expect(plugin.name).toBe('Demo Module');
    expect(plugin.version).toBe('1.2.3');
    expect(plugin.description).toBe('演示模块');
    expect(plugin.category).toBe('office');
    expect(plugin.author).toBe('Liri built-in');
    expect(plugin.tags).toEqual(['builtin', 'module']);
    expect(plugin.dependencies).toEqual(['core']);
    expect(plugin.dependencies).not.toBe(descriptor.dependencies);
    expect(plugin.optionalDependencies).toEqual(['monitoring']);
    expect(plugin.optionalDependencies).not.toBe(
      descriptor.optionalDependencies
    );
    expect(plugin.inject).toEqual(['kernel.configManager']);
    expect(plugin.inject).not.toBe(descriptor.inject);
    expect(plugin.injectOptional).toEqual(['kernel.eventSystem']);
    expect(plugin.provides).toEqual(['plugin.demo.api']);
    expect(plugin.initialize).toBeUndefined();
    expect(plugin.deactivate).toBeUndefined();
  });

  it('缺省 description / category 时使用安全默认值', () => {
    const plugin = toBuiltinModulePlugin(makeDescriptor());
    expect(plugin.description).toBe('Built-in module: demo-module');
    expect(plugin.category).toBe('module');
    expect(plugin.inject).toBeUndefined();
    expect(plugin.injectOptional).toBeUndefined();
    expect(plugin.provides).toBeUndefined();
  });
});

describe('A6-4-1 生命周期映射（经 PluginHost SDK 路径）', () => {
  let host: PluginHost;

  beforeEach(() => {
    resetKernelServiceRegistry();
    host = new PluginHost({}, {}, stubPorts);
  });

  afterEach(async () => {
    await host.destroy();
    resetKernelServiceRegistry();
  });

  it('activate 调 onReady；注销顺序 onDispose → onDestroy；onLoad 不接线', async () => {
    const calls: string[] = [];
    const descriptor = makeDescriptor({
      inject: ['kernel.configManager'],
      onLoad: () => {
        calls.push('onLoad');
      },
      onReady: () => {
        calls.push('onReady');
      },
      onDispose: () => {
        calls.push('onDispose');
      },
      onDestroy: () => {
        calls.push('onDestroy');
      },
    });

    await host.registerPluginFromSDK(toBuiltinModulePlugin(descriptor));
    expect(calls).toEqual(['onReady']);

    await host.unregisterPluginFromSDK(descriptor.id);
    expect(calls).toEqual(['onReady', 'onDispose', 'onDestroy']);
  });

  it('A6-4-4 确认语义：onReady 抛错被隔离（注册不失败），onDestroy 仍执行', async () => {
    const calls: string[] = [];
    const descriptor = makeDescriptor({
      onReady: () => {
        calls.push('onReady-throw');
        throw new Error('onReady boom');
      },
      onDispose: () => {
        calls.push('onDispose');
      },
      onDestroy: () => {
        calls.push('onDestroy');
      },
    });

    await expect(
      host.registerPluginFromSDK(toBuiltinModulePlugin(descriptor))
    ).resolves.toBeUndefined();
    expect(calls).toEqual(['onReady-throw']);
    expect(host.getRegistry().getPlugin(descriptor.id)?.id).toBe(descriptor.id);

    await host.unregisterPluginFromSDK(descriptor.id);
    expect(calls).toEqual(['onReady-throw', 'onDispose', 'onDestroy']);
    expect(host.getRegistry().getPlugin(descriptor.id)).toBeUndefined();
  });

  it('A6-4-4 确认语义：onDestroy 抛错被隔离，onDispose 与宿主注销清理继续', async () => {
    const calls: string[] = [];
    const descriptor = makeDescriptor({
      onReady: () => {
        calls.push('onReady');
      },
      onDispose: () => {
        calls.push('onDispose');
      },
      onDestroy: () => {
        calls.push('onDestroy-throw');
        throw new Error('onDestroy boom');
      },
    });

    await host.registerPluginFromSDK(toBuiltinModulePlugin(descriptor));
    await expect(
      host.unregisterPluginFromSDK(descriptor.id)
    ).resolves.toBeUndefined();
    expect(calls).toEqual(['onReady', 'onDispose', 'onDestroy-throw']);
    expect(host.getRegistry().getPlugin(descriptor.id)).toBeUndefined();
  });

  it('第三方插件 activate 失败仍走 PluginHost fail-fast（不改变既有语义）', async () => {
    const thirdParty = createPlugin({
      id: 'third-party-fail',
      name: 'Third Party Fail',
      version: '1.0.0',
      description: 'third party failure probe',
      author: 'test',
      category: 'other',
      activate: () => {
        throw new Error('third party boom');
      },
    });

    await expect(host.registerPluginFromSDK(thirdParty)).rejects.toMatchObject({
      code: 'SDK_PLUGIN_LIFECYCLE_FAILED',
    });
  });
});

describe('A6-4-1 70 模块投影', () => {
  it('createBuiltinModulePlugins 按顺序 manifest 投影全部 69 个模块', () => {
    const plugins = createBuiltinModulePlugins();

    expect(plugins.length).toBe(69);
    expect(plugins.map((plugin) => plugin.id)).toEqual(
      MODULE_INITIALIZATION_ORDER
    );

    for (const plugin of plugins) {
      const definition = MODULE_DEFINITIONS[plugin.id]!;
      expect(plugin.name).toBe(definition.displayName);
      expect(plugin.version).toBe(definition.version);
      expect(plugin.description).toBe(definition.description);
      expect(plugin.category).toBe(
        definition.pluginCapability ?? definition.category
      );
      expect(plugin.dependencies).toEqual(definition.dependencies);
      expect(plugin.optionalDependencies).toEqual(
        definition.optionalDependencies
      );
      expect(plugin.initialize).toBeUndefined();
    }
  });

  it('只投影 A4 生命周期钩子与能力类别：mail/calendar/cost/media 边界', () => {
    const mail = toBuiltinModuleDescriptor(MODULE_DEFINITIONS.mail!);
    expect(typeof mail.onReady).toBe('function');
    expect(typeof mail.onDestroy).toBe('function');
    expect(mail.category).toBe('office');

    const calendar = toBuiltinModuleDescriptor(MODULE_DEFINITIONS.calendar!);
    expect(typeof calendar.onReady).toBe('function');
    expect(typeof calendar.onDestroy).toBe('function');
    expect(calendar.category).toBe('office');

    // A6-4-4 batch8：cost 兼容 initialize 已迁为 onReady；旧兼容字段不进入新契约
    const cost = toBuiltinModuleDescriptor(MODULE_DEFINITIONS.cost!);
    expect('initialize' in cost).toBe(false);
    expect('destroy' in cost).toBe(false);
    expect(typeof cost.onReady).toBe('function');

    // A6-4-4 batch8：media 生命周期迁入定义层钩子（main.ts 只触发模块初始化）
    const media = toBuiltinModuleDescriptor(MODULE_DEFINITIONS.media!);
    expect(typeof media.onReady).toBe('function');
    expect(typeof media.onDestroy).toBe('function');
    expect(media.category).toBe('image_generation');
  });

  it('未知模块 id 投影 fail-fast（不静默跳过）', () => {
    expect(() => createBuiltinModulePlugins(['not-a-module'])).toThrow(
      /实体未找到/
    );
  });
});
