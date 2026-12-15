/**
 * A6-4-3 内置模块影子登记与观察测试
 *
 * 锁定：
 * - 影子开关默认关（零登记/零副作用），仅 BUILTIN_MODULE_SHADOW=observe|true 启用；
 * - PluginHost 影子登记不进入 PluginRegistry、不初始化内核服务、不执行任何生命周期钩子；
 * - 70 模块影子描述符与真实 ModuleRegistry 描述符对拍一致；
 * - modules.disabled、字段漂移与额外/缺失条目可被报告识别。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';
import { resetKernelServiceRegistry } from '@openliri/plugins/api/KernelServiceRegistry';
import type { BuiltinModuleDescriptor } from '@openliri/plugins/core/BuiltinModulePluginAdapter';
import {
  observeBuiltinModuleShadow,
  runBuiltinModuleShadowAtStartup,
} from '../../src/entrypoints/builtinModuleShadowObservation';
import {
  getBuiltinModuleShadowMode,
  parseBuiltinModuleShadowMode,
} from '../../src/entrypoints/builtinModuleShadowFlag';
import { createBuiltinModuleDescriptors } from '../../src/modules/builtinModulePlugins';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';
import { createLifecycleDescriptors } from '../../src/modules/lifecycleDescriptor';
import { ModuleRegistry } from '../../src/modules/ModuleRegistry';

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

const ENV_KEY = 'BUILTIN_MODULE_SHADOW';
const prevEnv = process.env[ENV_KEY];

afterEach(() => {
  if (prevEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = prevEnv;
});

function fullDescriptorsMap() {
  const registry = new ModuleRegistry();
  for (const definition of Object.values(MODULE_DEFINITIONS)) {
    registry.register(definition);
  }
  return registry.getLifecycleDescriptors();
}

describe('A6-4-3 影子开关解析', () => {
  it('仅 observe / true 显式开启，其余一律 off', () => {
    expect(parseBuiltinModuleShadowMode(undefined)).toBe('off');
    expect(parseBuiltinModuleShadowMode(null)).toBe('off');
    expect(parseBuiltinModuleShadowMode('')).toBe('off');
    expect(parseBuiltinModuleShadowMode('off')).toBe('off');
    expect(parseBuiltinModuleShadowMode('false')).toBe('off');
    expect(parseBuiltinModuleShadowMode('observe')).toBe('observe');
    expect(parseBuiltinModuleShadowMode(' true ')).toBe('observe');
    expect(parseBuiltinModuleShadowMode('TRUE')).toBe('observe');

    delete process.env[ENV_KEY];
    expect(getBuiltinModuleShadowMode()).toBe('off');
    process.env[ENV_KEY] = 'observe';
    expect(getBuiltinModuleShadowMode()).toBe('observe');
  });
});

describe('A6-4-3 PluginHost 影子登记（只读无副作用）', () => {
  it('登记/查询/清空不初始化子系统、不进 PluginRegistry、不执行生命周期钩子', () => {
    resetKernelServiceRegistry();
    const calls: string[] = [];
    const host = new PluginHost({}, {}, stubPorts);
    const descriptor: BuiltinModuleDescriptor = {
      id: 'shadow-demo',
      displayName: 'Shadow Demo',
      version: '1.0.0',
      dependencies: ['core'],
      optionalDependencies: [],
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
    };

    host.registerBuiltinModuleShadows([descriptor]);

    const internals = host as unknown as {
      _registry: unknown;
      _kernelRegistry: unknown;
      _sdkPlugins: Map<string, unknown>;
      _pendingSdkPlugins: Map<string, unknown>;
    };
    expect(host.getBuiltinModuleShadowCount()).toBe(1);
    expect(host.getBuiltinModuleShadow('shadow-demo')?.displayName).toBe(
      'Shadow Demo'
    );
    expect(host.getBuiltinModuleShadows().map((item) => item.id)).toEqual([
      'shadow-demo',
    ]);
    expect(internals._registry).toBeNull();
    expect(internals._kernelRegistry).toBeNull();
    expect(internals._sdkPlugins.size).toBe(0);
    expect(internals._pendingSdkPlugins.size).toBe(0);
    expect(host.getPendingSdkPlugins()).toEqual([]);
    expect(host.getStats().plugins.total).toBe(0);
    expect(calls).toEqual([]);

    // 只读副本：修改返回值不影响影子内部状态
    const copy = host.getBuiltinModuleShadow('shadow-demo')!;
    (copy.dependencies as string[]).push('mutated');
    expect(host.getBuiltinModuleShadow('shadow-demo')?.dependencies).toEqual([
      'core',
    ]);

    // 重复登记 fail-fast；清空后归零
    expect(() => host.registerBuiltinModuleShadows([descriptor])).toThrow(
      /already registered|BUILTIN_MODULE_SHADOW_DUPLICATE_ID/
    );
    host.clearBuiltinModuleShadows();
    expect(host.getBuiltinModuleShadowCount()).toBe(0);
    resetKernelServiceRegistry();
  });
});

describe('A6-4-3 影子观察对拍（70 模块 + modules.disabled）', () => {
  it('默认 70 模块影子与真实 ModuleRegistry 描述符对拍一致', () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    const actualDescriptors = fullDescriptorsMap();

    expect(actualDescriptors.size).toBe(70);
    const report = observeBuiltinModuleShadow(host, {
      actualDescriptors,
      disabledModuleIds: [],
    });

    expect(report.shadowCount).toBe(70);
    expect(report.registryCount).toBe(70);
    expect(report.missingInRegistry).toEqual([]);
    expect(report.unexpectedRegisteredDisabled).toEqual([]);
    expect(report.extraInRegistry).toEqual([]);
    expect(report.mismatches).toEqual([]);
    expect(report.consistent).toBe(true);
    // 观察面不初始化宿主、不执行钩子
    expect((host as unknown as { _registry: unknown })._registry).toBeNull();
    resetKernelServiceRegistry();
  });

  it('modules.disabled：禁用模块不在真实注册表 ⇒ 一致；未标记禁用或误注册 ⇒ 报差异', () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    const all = createLifecycleDescriptors(MODULE_DEFINITIONS);
    const withoutDocs = new Map(all);
    withoutDocs.delete('docs');

    const disabledReport = observeBuiltinModuleShadow(host, {
      actualDescriptors: withoutDocs,
      disabledModuleIds: ['docs'],
    });
    expect(disabledReport.disabledModuleIds).toEqual(['docs']);
    expect(disabledReport.missingInRegistry).toEqual([]);
    expect(disabledReport.consistent).toBe(true);

    const missingReport = observeBuiltinModuleShadow(
      new PluginHost({}, {}, stubPorts),
      {
        actualDescriptors: withoutDocs,
        disabledModuleIds: [],
      }
    );
    expect(missingReport.missingInRegistry).toEqual(['docs']);
    expect(missingReport.consistent).toBe(false);

    const wrongDisabledReport = observeBuiltinModuleShadow(
      new PluginHost({}, {}, stubPorts),
      {
        actualDescriptors: all,
        disabledModuleIds: ['docs'],
      }
    );
    expect(wrongDisabledReport.unexpectedRegisteredDisabled).toEqual(['docs']);
    expect(wrongDisabledReport.consistent).toBe(false);
    resetKernelServiceRegistry();
  });

  it('字段漂移 / 额外注册条目被报告识别', () => {
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    const actual = new Map(createLifecycleDescriptors(MODULE_DEFINITIONS));
    const core = actual.get('core')!;
    actual.set('core', {
      ...core,
      displayName: 'Core Drifted',
      dependencies: ['ghost-dep'],
      onReady: () => {},
    });
    actual.set('ghost-module', {
      id: 'ghost-module',
      displayName: 'Ghost',
      version: '1.0.0',
      dependencies: [],
      optionalDependencies: [],
    });

    const report = observeBuiltinModuleShadow(host, {
      actualDescriptors: actual,
      disabledModuleIds: [],
    });

    expect(report.consistent).toBe(false);
    expect(report.mismatches).toEqual([
      {
        moduleId: 'core',
        fields: ['displayName', 'dependencies', 'onReady'],
      },
    ]);
    expect(report.extraInRegistry).toEqual(['ghost-module']);
    resetKernelServiceRegistry();
  });
});

describe('A6-4-3 启动期影子开关（默认关 / 显式 observe）', () => {
  it('默认关闭：返回 null 且零影子登记', () => {
    delete process.env[ENV_KEY];
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    const report = runBuiltinModuleShadowAtStartup(host, {
      actualDescriptors: fullDescriptorsMap(),
      disabledModuleIds: [],
    });
    expect(report).toBeNull();
    expect(host.getBuiltinModuleShadowCount()).toBe(0);
    expect((host as unknown as { _registry: unknown })._registry).toBeNull();
    resetKernelServiceRegistry();
  });

  it('显式 observe：登记 70 影子并返回一致报告', () => {
    process.env[ENV_KEY] = 'observe';
    resetKernelServiceRegistry();
    const host = new PluginHost({}, {}, stubPorts);
    const report = runBuiltinModuleShadowAtStartup(host, {
      actualDescriptors: fullDescriptorsMap(),
      disabledModuleIds: [],
    });
    expect(report?.consistent).toBe(true);
    expect(report?.shadowCount).toBe(70);
    expect(host.getBuiltinModuleShadowCount()).toBe(70);
    expect(createBuiltinModuleDescriptors().length).toBe(70);
    resetKernelServiceRegistry();
  });
});
