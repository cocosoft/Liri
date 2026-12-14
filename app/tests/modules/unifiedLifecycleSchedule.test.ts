/**
 * A4-3 统一生命周期调度查询（描述符驱动 + 批次 1）测试
 */
import { describe, expect, it, beforeEach } from 'bun:test';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
  deferredLoader,
  getEssentialModuleIds,
  getDeferredModuleIds,
  getOnDemandModuleIds,
  getModulePriority,
  getModuleLoadMode,
} from '@openliri/kernel/LazyModuleStrategy';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
} from '../../src/modules/ModuleDefinitions';
import {
  UNIFIED_SCHEDULE_BATCHES,
  UNIFIED_SCHEDULE_MODULES,
  assertUnifiedScheduleConsistency,
  getDeferredModuleIdsUnified,
  getDestroyOrderUnified,
  getEssentialModuleIdsUnified,
  getInitializationOrderUnified,
  getOnDemandModuleIdsUnified,
  isUnifiedScheduled,
  projectModuleSchedule,
  resolveEffectiveSchedule,
} from '../../src/modules/unifiedLifecycleSchedule';
import {
  createLifecycleDescriptors,
  fromModuleDefinition,
  type UnifiedLifecycleDescriptor,
} from '../../src/modules/lifecycleDescriptor';
import { ModuleInitializer } from '../../src/modules/ModuleInitializer';
import {
  initRegistry,
  ModuleCategory,
  type ModuleDefinition,
} from '../../src/modules/moduleTypes';

function descriptorLookup() {
  const descriptors = createLifecycleDescriptors(MODULE_DEFINITIONS);
  return {
    descriptors,
    lookup: (id: string): UnifiedLifecycleDescriptor | undefined =>
      descriptors.get(id),
  };
}

describe('A4-3 统一生命周期调度查询', () => {
  it('批次 1 清单：7 个外围低风险模块，定义/顺序/优先级/加载模式全部匹配', () => {
    expect([...UNIFIED_SCHEDULE_BATCHES['batch1']!]).toEqual([
      'analytics',
      'diagnostics',
      'docs',
      'knowledge',
      'query',
      'streaming',
      'workflow',
    ]);
    for (const id of UNIFIED_SCHEDULE_BATCHES['batch1']!) {
      expect(isUnifiedScheduled(id)).toBe(true);
      expect(MODULE_DEFINITIONS[id]).toBeDefined();
      expect(MODULE_INITIALIZATION_ORDER).toContain(id);
      expect(getModulePriority(id)).toBe(ModuleLoadPriority.DEFERRED);
      expect(getModuleLoadMode(id)).toBe(DynamicLoadMode.BATCH);
    }
  });

  it('批次 2 清单：30 个外围 DEFERRED 模块（含 19 个 ON_DEMAND 与 session）', () => {
    const batch2 = [...UNIFIED_SCHEDULE_BATCHES['batch2']!];
    expect(batch2.length).toBe(30);
    for (const id of batch2) {
      expect(isUnifiedScheduled(id)).toBe(true);
      expect(MODULE_DEFINITIONS[id]).toBeDefined();
      expect(MODULE_INITIALIZATION_ORDER).toContain(id);
      expect(getModulePriority(id)).toBe(ModuleLoadPriority.DEFERRED);
    }
    const onDemand = batch2.filter(
      (id) => getModuleLoadMode(id) === DynamicLoadMode.ON_DEMAND
    );
    expect([...onDemand].sort()).toEqual([
      'acp',
      'auto-reply',
      'buddy',
      'chronos',
      'daemon',
      'delivery',
      'enterprise',
      'extensions',
      'flows',
      'ink',
      'insights',
      'keybindings',
      'lsp',
      'memory',
      'remote',
      'terminal',
      'ui',
      'vim',
      'voice',
    ]);
    expect(batch2).toContain('session');

    expect(isUnifiedScheduled('core')).toBe(false);
    expect(() => assertUnifiedScheduleConsistency()).not.toThrow();
  });

  it('批次 3 清单：6 个带钩子/显式调用点模块（mcp/doc CRITICAL + 4 个 DEFERRED）', () => {
    const batch3 = [...UNIFIED_SCHEDULE_BATCHES['batch3']!];
    expect(batch3).toEqual(['mcp', 'doc', 'cost', 'mail', 'calendar', 'media']);
    for (const id of batch3) {
      expect(isUnifiedScheduled(id)).toBe(true);
      expect(MODULE_INITIALIZATION_ORDER).toContain(id);
    }
    expect(getModulePriority('mcp')).toBe(ModuleLoadPriority.CRITICAL);
    expect(getModulePriority('doc')).toBe(ModuleLoadPriority.CRITICAL);
    for (const id of ['cost', 'mail', 'calendar', 'media']) {
      expect(getModulePriority(id)).toBe(ModuleLoadPriority.DEFERRED);
    }
    // 钩子声明仍在（调度切换不改变钩子接线）
    expect(typeof MODULE_DEFINITIONS['mcp']!.initialize).toBe('function');
    expect(typeof MODULE_DEFINITIONS['cost']!.initialize).toBe('function');
    for (const id of ['mail', 'calendar']) {
      expect(typeof MODULE_DEFINITIONS[id]!.onReady).toBe('function');
      expect(typeof MODULE_DEFINITIONS[id]!.onDestroy).toBe('function');
    }
  });

  it('批次 4 清单：6 个安全域模块（只切调度来源，安全语义不变）', () => {
    const batch4 = [...UNIFIED_SCHEDULE_BATCHES['batch4']!];
    expect(batch4).toEqual([
      'security',
      'oauth',
      'permission',
      'featureflags',
      'credentials',
      'sandbox',
    ]);
    for (const id of batch4) {
      expect(isUnifiedScheduled(id)).toBe(true);
      expect(MODULE_INITIALIZATION_ORDER).toContain(id);
      expect(getModulePriority(id)).toBe(ModuleLoadPriority.DEFERRED);
    }
    // 4 个 ON_DEMAND + 2 个 BATCH（与旧表一致）
    expect(
      batch4
        .filter((id) => getModuleLoadMode(id) === DynamicLoadMode.ON_DEMAND)
        .sort()
    ).toEqual(['credentials', 'featureflags', 'sandbox', 'security']);
    expect(
      batch4
        .filter((id) => getModuleLoadMode(id) === DynamicLoadMode.BATCH)
        .sort()
    ).toEqual(['oauth', 'permission']);
    // 合并清单：7 + 30 + 6 + 6 = 49 且无重复
    expect(UNIFIED_SCHEDULE_MODULES.length).toBe(49);
    expect(new Set(UNIFIED_SCHEDULE_MODULES).size).toBe(49);
  });

  it('描述符携带 schedule：仅已切换批次写入，值与旧表投影一致', () => {
    for (const id of UNIFIED_SCHEDULE_MODULES) {
      const descriptor = fromModuleDefinition(MODULE_DEFINITIONS[id]!);
      expect(descriptor.schedule).toEqual(projectModuleSchedule(id));
      // 拷贝而非共享引用
      expect(descriptor.schedule).not.toBe(projectModuleSchedule(id));
    }
    // 未切换（批次 5 的 core / infrastructure）保持 undefined
    expect(
      fromModuleDefinition(MODULE_DEFINITIONS['core']!).schedule
    ).toBeUndefined();
    expect(
      fromModuleDefinition(MODULE_DEFINITIONS['infrastructure']!).schedule
    ).toBeUndefined();
  });

  it('全量 70 模块对拍：统一查询与旧函数逐项深等', () => {
    const { lookup } = descriptorLookup();
    const order = [...MODULE_INITIALIZATION_ORDER];
    expect(getInitializationOrderUnified(order, lookup)).toEqual(order);
    expect(getEssentialModuleIdsUnified(order, lookup)).toEqual(
      getEssentialModuleIds(order)
    );
    expect(getDeferredModuleIdsUnified(order, lookup)).toEqual(
      getDeferredModuleIds(order)
    );
    expect(getOnDemandModuleIdsUnified(order, lookup)).toEqual(
      getOnDemandModuleIds(order)
    );
    expect(getDestroyOrderUnified(order, lookup)).toEqual([...order].reverse());
  });

  it('fail-fast：清单内描述符缺 schedule / 清单重复 / 未知 id / 顺序缺失', () => {
    expect(() => resolveEffectiveSchedule('docs', undefined)).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('docs', {})).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('docs')).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('session')).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('mail')).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('security')).toThrow(
      /缺少描述符 schedule/
    );

    // 清单外回退旧表投影
    expect(resolveEffectiveSchedule('core', undefined)).toEqual(
      projectModuleSchedule('core')
    );

    expect(() => assertUnifiedScheduleConsistency(['docs', 'docs'])).toThrow(
      /重复模块 id/
    );
    expect(() => assertUnifiedScheduleConsistency(['not-a-module'])).toThrow(
      /未知模块 id/
    );
    expect(() => projectModuleSchedule('not-a-module')).toThrow(/未在/);
  });
});

interface FakeRegistry {
  registered: string[];
  initialized: string[];
  destroyed: string[];
  all: Map<string, ModuleDefinition>;
}

describe('A4-3 ModuleInitializer 接入（批次 1 与旧路径对拍）', () => {
  let calls: FakeRegistry;
  let init: ModuleInitializer;
  let gatewayCalls = 0;

  beforeEach(() => {
    calls = { registered: [], initialized: [], destroyed: [], all: new Map() };
    const fake = {
      register(definition: ModuleDefinition): void {
        calls.registered.push(definition.id);
        calls.all.set(definition.id, definition);
      },
      async initialize(moduleId: string): Promise<void> {
        calls.initialized.push(moduleId);
      },
      async destroy(moduleId: string): Promise<void> {
        calls.destroyed.push(moduleId);
      },
      find(moduleId: string): ModuleDefinition | undefined {
        return calls.all.get(moduleId);
      },
      getLifecycleDescriptor(moduleId: string) {
        const definition = calls.all.get(moduleId);
        return definition ? fromModuleDefinition(definition) : undefined;
      },
      getStatistics() {
        return {
          total: calls.all.size,
          initialized: 0,
          byCategory: {} as Record<ModuleCategory, number>,
        };
      },
    };
    initRegistry(fake);
    init = new ModuleInitializer();
    gatewayCalls = 0;
    (
      init as unknown as { _registerCombinedGateway: () => Promise<void> }
    )._registerCombinedGateway = async () => {
      gatewayCalls++;
    };
  });

  it('initializeEssentialModules 顺序与旧 essential 集合一致', async () => {
    init.registerAllModules();
    await init.initializeEssentialModules();
    expect(calls.initialized).toEqual(
      getEssentialModuleIds(MODULE_INITIALIZATION_ORDER)
    );
  });

  it('initializeAllModules / destroyAllModules 顺序与旧路径一致', async () => {
    init.registerAllModules();
    await init.initializeAllModules();
    expect(calls.initialized).toEqual([...MODULE_INITIALIZATION_ORDER]);
    // 批次 2 的 session 后置钩子仍被触发一次（未被统一切换破坏）
    expect(gatewayCalls).toBe(1);

    await init.destroyAllModules();
    expect(calls.destroyed).toEqual([...MODULE_INITIALIZATION_ORDER].reverse());
  });

  it('scheduleDeferredModules 批次与旧 deferred 集合一致；禁用切换模块仍被跳过', () => {
    const originalSchedule = deferredLoader.schedule;
    let scheduledIds: string[] = [];
    deferredLoader.schedule = ((ids: string[]) => {
      scheduledIds = [...ids];
    }) as typeof deferredLoader.schedule;
    try {
      init.registerAllModules({ disabled: ['docs'] });
      init.scheduleDeferredModules();
      expect(scheduledIds).toEqual(
        getDeferredModuleIds(MODULE_INITIALIZATION_ORDER).filter(
          (id) => id !== 'docs'
        )
      );
      expect(calls.registered).not.toContain('docs');
    } finally {
      deferredLoader.schedule = originalSchedule;
    }
  });
});
