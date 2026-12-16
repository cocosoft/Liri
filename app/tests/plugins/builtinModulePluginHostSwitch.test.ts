/**
 * A6-4-4 分批切换（batch1/batch2/...）测试
 *
 * 锁定：
 * - 低风险批次包含 DEFERRED+BATCH 且无生命周期钩子的模块，不含安全/会话核心；
 * - 已切换模块的 onReady/onDestroy 执行经注入的 PluginHost 生命周期端口，
 *   不直接调用 descriptor 钩子；未切换模块仍走旧直连路径；
 * - 端口未注入时保留旧入口回退；端口抛错按隔离语义不阻断；
 * - PluginHost 端口实现经适配器注册/注销内置模块，保持 onReady/onDestroy 隔离。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';
import { resetKernelServiceRegistry } from '@openliri/plugins/api/KernelServiceRegistry';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';
import {
  ModuleCategory,
  type ModuleDefinition,
} from '../../src/modules/moduleTypes';
import { ModuleRegistry } from '../../src/modules/ModuleRegistry';
import {
  BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES,
  BUILTIN_MODULE_PLUGIN_HOST_SWITCHED_MODULE_IDS,
  isBuiltinModulePluginHostManaged,
} from '../../src/modules/builtinModulePluginHostSwitch';
import {
  registerBuiltinModuleLifecyclePort,
  resolveBuiltinModuleLifecyclePort,
} from '../../src/modules/builtinModuleLifecyclePort';
import type { UnifiedLifecycleDescriptor } from '../../src/modules/lifecycleDescriptor';
import {
  createPluginHostBuiltinModuleLifecyclePort,
  registerPluginHostBuiltinModuleLifecyclePort,
} from '../../src/plugins/builtinModuleLifecyclePort';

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

afterEach(() => {
  registerBuiltinModuleLifecyclePort(null);
  resetKernelServiceRegistry();
});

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

function registerCoreInfraAndDocs(
  registry: ModuleRegistry,
  docsOverrides: Partial<ModuleDefinition> = {}
): void {
  registry.register(MODULE_DEFINITIONS.core!);
  registry.register(MODULE_DEFINITIONS.infrastructure!);
  registry.register({
    ...MODULE_DEFINITIONS.docs!,
    ...docsOverrides,
  });
}

describe('A6-4-4 分批清单', () => {
  it('batch1 / batch2 仅含 DEFERRED+BATCH、无钩子的低风险模块，不含安全/会话核心', () => {
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch1]).toEqual([
      'analytics',
      'diagnostics',
      'docs',
      'knowledge',
      'query',
      'streaming',
      'workflow',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch2]).toEqual([
      'cli',
      'services',
      'utils',
      'governance',
      'skills',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch3]).toEqual([
      'mail',
      'calendar',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch4]).toEqual([
      'buddy',
      'chronos',
      'daemon',
      'delivery',
      'lsp',
      'voice',
      'keybindings',
      'acp',
      'vim',
      'flows',
      'auto-reply',
      'extensions',
      'insights',
      'terminal',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch5]).toEqual([
      'cache',
      'config',
      'context',
      'error',
      'hooks',
      'logger',
      'monitoring',
      'performance',
      'gateway',
      'infrastructure',
      'core',
      'modules',
      'bootstrap',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch6]).toEqual([
      'ai',
      'tools',
      'commands',
      'plugin-sdk',
      'plugins',
      'channels',
      'ecosystem',
      'sdk',
      'doc',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch7]).toEqual([
      'agent',
      'ink',
      'ui',
      'memory',
      'runtime',
      'tasks',
    ]);
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch8]).toEqual([
      'cost',
      'mcp',
      'media',
      'enterprise',
    ]);
    expect(BUILTIN_MODULE_PLUGIN_HOST_SWITCHED_MODULE_IDS.length).toBe(60);
    expect(new Set(BUILTIN_MODULE_PLUGIN_HOST_SWITCHED_MODULE_IDS).size).toBe(
      60
    );

    const noHookBatchIds = [
      ...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch1,
      ...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch2,
    ];
    for (const id of noHookBatchIds) {
      const definition = MODULE_DEFINITIONS[id]!;
      expect(definition).toBeDefined();
      expect(definition.schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);
      expect(definition.schedule?.loadMode ?? DynamicLoadMode.BATCH).toBe(
        DynamicLoadMode.BATCH
      );
      expect(definition.initialize).toBeUndefined();
      expect(definition.destroy).toBeUndefined();
      expect(definition.onLoad).toBeUndefined();
      expect(definition.onReady).toBeUndefined();
      expect(definition.onDestroy).toBeUndefined();
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }

    for (const excluded of [
      'security',
      'permission',
      'sandbox',
      'credentials',
      'oauth',
      'featureflags',
      'session',
      'chat',
      'bridge',
      'remote',
    ]) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });

  it('batch3 仅含非安全/非核心钩子模块 mail/calendar，钩子已声明且被管理', () => {
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch3]).toEqual([
      'mail',
      'calendar',
    ]);

    for (const id of BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch3) {
      const definition = MODULE_DEFINITIONS[id]!;
      expect(definition.schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);
      expect(definition.schedule?.loadMode).toBe(DynamicLoadMode.ON_DEMAND);
      expect(typeof definition.onReady).toBe('function');
      expect(typeof definition.onDestroy).toBe('function');
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }

    for (const excluded of ['security', 'session', 'chat']) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });

  it('batch4 仅含 DEFERRED+ON_DEMAND、无钩子的外围模块，不含核心/安全域', () => {
    for (const id of BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch4) {
      const definition = MODULE_DEFINITIONS[id]!;
      expect(definition).toBeDefined();
      expect(definition.schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);
      expect(definition.schedule?.loadMode).toBe(DynamicLoadMode.ON_DEMAND);
      expect(definition.initialize).toBeUndefined();
      expect(definition.destroy).toBeUndefined();
      expect(definition.onLoad).toBeUndefined();
      expect(definition.onReady).toBeUndefined();
      expect(definition.onDestroy).toBeUndefined();
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }

    for (const excluded of [
      'security',
      'session',
      'chat',
      'bridge',
      'remote',
    ]) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });

  it('batch5 仅含 CRITICAL 基础/观测层无钩子模块，不含安全/会话/业务 CRITICAL', () => {
    for (const id of BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch5) {
      const definition = MODULE_DEFINITIONS[id]!;
      expect(definition).toBeDefined();
      expect(definition.schedule?.priority).toBe(ModuleLoadPriority.CRITICAL);
      expect(definition.schedule?.loadMode ?? DynamicLoadMode.BATCH).toBe(
        DynamicLoadMode.BATCH
      );
      expect(definition.initialize).toBeUndefined();
      expect(definition.destroy).toBeUndefined();
      expect(definition.onLoad).toBeUndefined();
      expect(definition.onReady).toBeUndefined();
      expect(definition.onDestroy).toBeUndefined();
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }

    for (const excluded of [
      'session',
      'chat',
      'bridge',
      'remote',
      'security',
      'permission',
      'sandbox',
      'credentials',
      'oauth',
      'featureflags',
    ]) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });

  it('batch6 仅含 CRITICAL 业务/插件/渠道/文档层模块（doc 已声明钩子），不含安全/会话/遗留钩子', () => {
    for (const id of BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch6) {
      const definition = MODULE_DEFINITIONS[id]!;
      expect(definition).toBeDefined();
      expect(definition.schedule?.priority).toBe(ModuleLoadPriority.CRITICAL);
      expect(definition.schedule?.loadMode ?? DynamicLoadMode.BATCH).toBe(
        DynamicLoadMode.BATCH
      );
      expect(definition.initialize).toBeUndefined();
      expect(definition.destroy).toBeUndefined();
      expect(definition.onLoad).toBeUndefined();
      // 2026-12-16：doc 接入声明式 onReady/onDestroy（统一生命周期后台触发），其余仍无钩子
      if (id === 'doc') {
        expect(typeof definition.onReady).toBe('function');
        expect(typeof definition.onDestroy).toBe('function');
      } else {
        expect(definition.onReady).toBeUndefined();
        expect(definition.onDestroy).toBeUndefined();
      }
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }

    for (const excluded of [
      'session',
      'chat',
      'bridge',
      'remote',
      'security',
      'permission',
      'sandbox',
      'credentials',
      'oauth',
      'featureflags',
    ]) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });

  it('batch7 仅含剩余 deferred/on-demand 无钩子边界模块，不含安全/会话/遗留', () => {
    const expectedModes: Record<string, DynamicLoadMode> = {
      agent: DynamicLoadMode.BATCH,
      ink: DynamicLoadMode.ON_DEMAND,
      ui: DynamicLoadMode.ON_DEMAND,
      memory: DynamicLoadMode.ON_DEMAND,
      runtime: DynamicLoadMode.BATCH,
      tasks: DynamicLoadMode.BATCH,
    };
    for (const id of BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch7) {
      const definition = MODULE_DEFINITIONS[id]!;
      expect(definition).toBeDefined();
      expect(definition.schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);
      expect(definition.schedule?.loadMode ?? DynamicLoadMode.BATCH).toBe(
        expectedModes[id]
      );
      expect(definition.initialize).toBeUndefined();
      expect(definition.destroy).toBeUndefined();
      expect(definition.onLoad).toBeUndefined();
      expect(definition.onReady).toBeUndefined();
      expect(definition.onDestroy).toBeUndefined();
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }

    for (const excluded of [
      'security',
      'oauth',
      'permission',
      'featureflags',
      'credentials',
      'sandbox',
      'session',
      'chat',
      'bridge',
      'remote',
    ]) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });

  it('batch8 遗留生命周期迁移：cost/mcp 兼容钩子迁为 onReady/onDestroy，media 钩子化，enterprise 无钩子', () => {
    expect([...BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch8]).toEqual([
      'cost',
      'mcp',
      'media',
      'enterprise',
    ]);

    const cost = MODULE_DEFINITIONS.cost!;
    expect(cost.initialize).toBeUndefined();
    expect(typeof cost.onReady).toBe('function');
    expect(cost.schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);

    const mcp = MODULE_DEFINITIONS.mcp!;
    expect(mcp.initialize).toBeUndefined();
    expect(mcp.destroy).toBeUndefined();
    expect(typeof mcp.onReady).toBe('function');
    expect(typeof mcp.onDestroy).toBe('function');
    expect(mcp.schedule?.priority).toBe(ModuleLoadPriority.CRITICAL);

    const media = MODULE_DEFINITIONS.media!;
    expect(media.initialize).toBeUndefined();
    expect(media.destroy).toBeUndefined();
    expect(typeof media.onReady).toBe('function');
    expect(typeof media.onDestroy).toBe('function');
    expect(media.schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);

    const enterprise = MODULE_DEFINITIONS.enterprise!;
    expect(enterprise.initialize).toBeUndefined();
    expect(enterprise.destroy).toBeUndefined();
    expect(enterprise.onReady).toBeUndefined();
    expect(enterprise.onDestroy).toBeUndefined();
    expect(enterprise.schedule?.loadMode).toBe(DynamicLoadMode.ON_DEMAND);

    for (const id of BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES.batch8) {
      expect(isBuiltinModulePluginHostManaged(id)).toBe(true);
    }
    for (const excluded of [
      'security',
      'oauth',
      'permission',
      'featureflags',
      'credentials',
      'sandbox',
      'session',
      'chat',
      'bridge',
      'remote',
    ]) {
      expect(isBuiltinModulePluginHostManaged(excluded)).toBe(false);
    }
  });
});

describe('A6-4-4 ModuleRegistry 生命周期端口路由', () => {
  it('已切换模块：onReady/onDestroy 经端口执行，不重复调用 descriptor 钩子', async () => {
    const calls: string[] = [];
    registerBuiltinModuleLifecyclePort({
      async activate(descriptor: UnifiedLifecycleDescriptor) {
        calls.push(`activate:${descriptor.id}`);
      },
      async deactivate(moduleId: string) {
        calls.push(`deactivate:${moduleId}`);
      },
    });

    const registry = new ModuleRegistry();
    registerCoreInfraAndDocs(registry, {
      onReady: async () => {
        calls.push('direct:onReady');
      },
      onDestroy: async () => {
        calls.push('direct:onDestroy');
      },
    });

    await registry.initialize('docs');
    // docs 依赖的 core/infrastructure 同属已切换批次，按依赖序先经端口激活
    expect(calls).toEqual([
      'activate:core',
      'activate:infrastructure',
      'activate:docs',
    ]);
    expect(registry.getStatistics().initialized).toBeGreaterThanOrEqual(1);

    await registry.destroy('docs');
    expect(calls).toEqual([
      'activate:core',
      'activate:infrastructure',
      'activate:docs',
      'deactivate:docs',
    ]);
  });

  it('未切换模块仍走直连 descriptor 钩子（端口不被调用）', async () => {
    const calls: string[] = [];
    registerBuiltinModuleLifecyclePort({
      async activate() {
        calls.push('port:activate');
      },
      async deactivate() {
        calls.push('port:deactivate');
      },
    });

    const registry = new ModuleRegistry();
    registry.register(
      makeDef({
        id: 'fake-module',
        onReady: async () => {
          calls.push('direct:onReady');
        },
        onDestroy: async () => {
          calls.push('direct:onDestroy');
        },
      })
    );

    await registry.initialize('fake-module');
    await registry.destroy('fake-module');
    expect(calls).toEqual(['direct:onReady', 'direct:onDestroy']);
  });

  it('端口未注入时，已切换模块回退旧入口（直连 descriptor 钩子）', async () => {
    registerBuiltinModuleLifecyclePort(null);
    const calls: string[] = [];

    const registry = new ModuleRegistry();
    registerCoreInfraAndDocs(registry, {
      onReady: async () => {
        calls.push('direct:onReady');
      },
      onDestroy: async () => {
        calls.push('direct:onDestroy');
      },
    });

    await registry.initialize('docs');
    await registry.destroy('docs');
    expect(calls).toEqual(['direct:onReady', 'direct:onDestroy']);
  });

  it('batch3 钩子模块 mail：端口激活/注销不重复直连；无端口回退直连钩子', async () => {
    const calls: string[] = [];
    registerBuiltinModuleLifecyclePort({
      async activate(descriptor: UnifiedLifecycleDescriptor) {
        calls.push(`activate:${descriptor.id}`);
      },
      async deactivate(moduleId: string) {
        calls.push(`deactivate:${moduleId}`);
      },
    });

    const registry = new ModuleRegistry();
    registry.register({
      ...MODULE_DEFINITIONS.mail!,
      dependencies: [],
      optionalDependencies: [],
      onReady: async () => {
        calls.push('direct:onReady');
      },
      onDestroy: async () => {
        calls.push('direct:onDestroy');
      },
    });
    await registry.initialize('mail');
    await registry.destroy('mail');
    expect(calls).toEqual(['activate:mail', 'deactivate:mail']);

    const fallbackCalls: string[] = [];
    registerBuiltinModuleLifecyclePort(null);
    const fallbackRegistry = new ModuleRegistry();
    fallbackRegistry.register({
      ...MODULE_DEFINITIONS.mail!,
      dependencies: [],
      optionalDependencies: [],
      onReady: async () => {
        fallbackCalls.push('direct:onReady');
      },
      onDestroy: async () => {
        fallbackCalls.push('direct:onDestroy');
      },
    });
    await fallbackRegistry.initialize('mail');
    await fallbackRegistry.destroy('mail');
    expect(fallbackCalls).toEqual(['direct:onReady', 'direct:onDestroy']);
  });

  it('端口 activate/deactivate 抛错按隔离语义不阻断初始化与销毁', async () => {
    registerBuiltinModuleLifecyclePort({
      async activate() {
        throw new Error('port activate boom');
      },
      async deactivate() {
        throw new Error('port deactivate boom');
      },
    });

    const registry = new ModuleRegistry();
    registerCoreInfraAndDocs(registry);

    await expect(registry.initialize('docs')).resolves.toBeUndefined();
    expect(registry.getStatistics().initialized).toBeGreaterThanOrEqual(1);
    await expect(registry.destroy('docs')).resolves.toBeUndefined();
  });
});

describe('A6-4-4 PluginHost 生命周期端口实现', () => {
  it('端口实现经 PluginHost 注册/注销内置模块，保持 onDispose → onDestroy 与隔离', async () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    const calls: string[] = [];
    const port = createPluginHostBuiltinModuleLifecyclePort(host);
    const descriptor: UnifiedLifecycleDescriptor = {
      id: 'docs',
      displayName: 'Docs',
      version: '1.0.0',
      dependencies: ['core', 'infrastructure'],
      optionalDependencies: [],
      onReady: () => {
        calls.push('ready');
      },
      onDispose: () => {
        calls.push('dispose');
      },
      onDestroy: () => {
        calls.push('destroy');
      },
    };

    await port.activate(descriptor);
    expect(calls).toEqual(['ready']);
    expect(host.getRegistry().getPlugin('docs')?.id).toBe('docs');

    await port.deactivate('docs');
    expect(calls).toEqual(['ready', 'dispose', 'destroy']);
    expect(host.getRegistry().getPlugin('docs')).toBeUndefined();
    await host.destroy();
  });

  it('batch3 钩子模块经真实 PluginHost 端口注册/注销，钩子执行且注销清理', async () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    registerPluginHostBuiltinModuleLifecyclePort(host);
    const calls: string[] = [];
    const registry = new ModuleRegistry();
    registry.register({
      ...MODULE_DEFINITIONS.mail!,
      dependencies: [],
      optionalDependencies: [],
      onReady: async () => {
        calls.push('ready');
      },
      onDestroy: async () => {
        calls.push('destroy');
      },
    });

    await registry.initialize('mail');
    expect(calls).toEqual(['ready']);
    expect(host.getRegistry().getPlugin('mail')?.id).toBe('mail');

    await registry.destroy('mail');
    expect(calls).toEqual(['ready', 'destroy']);
    expect(host.getRegistry().getPlugin('mail')).toBeUndefined();
    await host.destroy();
  });

  it('batch5 CRITICAL 模块 core 经真实 PluginHost 端口激活/注销成功', async () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    registerPluginHostBuiltinModuleLifecyclePort(host);
    const calls: string[] = [];
    const registry = new ModuleRegistry();
    registry.register({
      ...MODULE_DEFINITIONS.core!,
      dependencies: [],
      optionalDependencies: [],
      onReady: async () => {
        calls.push('ready');
      },
      onDestroy: async () => {
        calls.push('destroy');
      },
    });

    await registry.initialize('core');
    expect(calls).toEqual(['ready']);
    expect(host.getRegistry().getPlugin('core')?.id).toBe('core');

    await registry.destroy('core');
    expect(calls).toEqual(['ready', 'destroy']);
    expect(host.getRegistry().getPlugin('core')).toBeUndefined();
    await host.destroy();
  });

  it('registerPluginHostBuiltinModuleLifecyclePort 装配全局端口并可经 ModuleRegistry 驱动真实 host', async () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    registerPluginHostBuiltinModuleLifecyclePort(host);
    expect(resolveBuiltinModuleLifecyclePort()).not.toBeNull();

    const registry = new ModuleRegistry();
    registerCoreInfraAndDocs(registry);
    await registry.initialize('docs');
    expect(host.getRegistry().getPlugin('docs')?.id).toBe('docs');

    await registry.destroy('docs');
    expect(host.getRegistry().getPlugin('docs')).toBeUndefined();
    await host.destroy();
  });
});
