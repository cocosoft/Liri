/**
 * A4-3 / A4-4 统一生命周期调度查询（描述符驱动 + 定义层声明）测试
 */
import { describe, expect, it, beforeEach } from 'bun:test';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
  deferredLoader,
} from '@openliri/kernel/LazyModuleStrategy';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
} from '../../src/modules/ModuleDefinitions';
import {
  assertUnifiedScheduleConsistency,
  getDeferredModuleIdsUnified,
  getDestroyOrderUnified,
  getEssentialModuleIdsUnified,
  getInitializationOrderUnified,
  getOnDemandModuleIdsUnified,
  isOnDemandSchedule,
  projectModuleSchedule,
  resolveEffectiveSchedule,
  validateScheduleDeclarations,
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

function declarationOf(id: string) {
  return MODULE_DEFINITIONS[id]!.schedule!;
}

function expectedEssentialIds(): string[] {
  return MODULE_INITIALIZATION_ORDER.filter(
    (id) => declarationOf(id).priority === ModuleLoadPriority.CRITICAL
  );
}

function expectedDeferredBatchIds(): string[] {
  return MODULE_INITIALIZATION_ORDER.filter((id) => {
    const schedule = declarationOf(id);
    return (
      schedule.priority === ModuleLoadPriority.DEFERRED &&
      (schedule.loadMode ?? DynamicLoadMode.BATCH) !== DynamicLoadMode.ON_DEMAND
    );
  });
}

function expectedOnDemandIds(): string[] {
  return MODULE_INITIALIZATION_ORDER.filter((id) => {
    const schedule = declarationOf(id);
    return (
      schedule.priority === ModuleLoadPriority.DEFERRED &&
      (schedule.loadMode ?? DynamicLoadMode.BATCH) === DynamicLoadMode.ON_DEMAND
    );
  });
}

describe('A4-4 定义层调度声明与统一查询', () => {
  it('全部 70 个模块声明 schedule：23 CRITICAL / 47 DEFERRED / 25 ON_DEMAND', () => {
    const declaredIds = Object.keys(MODULE_DEFINITIONS);
    expect(declaredIds.length).toBe(70);
    const critical = declaredIds.filter(
      (id) => declarationOf(id).priority === ModuleLoadPriority.CRITICAL
    );
    expect(critical.length).toBe(23);
    for (const id of critical) {
      expect((declarationOf(id).trigger ?? '').length).toBeGreaterThan(0);
    }
    for (const id of declaredIds) {
      const declaration = declarationOf(id);
      expect(Object.values(ModuleLoadPriority)).toContain(declaration.priority);
      if (declaration.loadMode !== undefined) {
        expect(Object.values(DynamicLoadMode)).toContain(declaration.loadMode);
      }
    }
    expect(expectedEssentialIds().length).toBe(23);
    expect(expectedDeferredBatchIds().length).toBe(22);
    expect(expectedOnDemandIds().length).toBe(25);
    // 关键成员哨兵
    expect(declarationOf('workflow')).toEqual({
      priority: ModuleLoadPriority.DEFERRED,
    });
    expect(declarationOf('memory')).toEqual({
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    });
    expect(() => assertUnifiedScheduleConsistency()).not.toThrow();
  });

  it('描述符携带 schedule：全部 70 个模块，值与定义层投影一致且为拷贝', () => {
    for (const id of Object.keys(MODULE_DEFINITIONS)) {
      const descriptor = fromModuleDefinition(MODULE_DEFINITIONS[id]!);
      expect(descriptor.schedule).toEqual(projectModuleSchedule(id));
      // 拷贝而非共享引用
      expect(descriptor.schedule).not.toBe(projectModuleSchedule(id));
    }
  });

  it('全量 70 模块：统一查询与定义层声明一致（顺序/分层/关键成员）', () => {
    const { lookup } = descriptorLookup();
    const order = [...MODULE_INITIALIZATION_ORDER];
    expect(getInitializationOrderUnified(order, lookup)).toEqual(order);
    const essential = getEssentialModuleIdsUnified(order, lookup);
    expect(essential).toEqual(expectedEssentialIds());
    expect(essential).toContain('core');
    expect(essential).toContain('doc');
    expect(essential).toContain('mcp');
    expect(essential).not.toContain('workflow');

    const deferred = getDeferredModuleIdsUnified(order, lookup);
    expect(deferred).toEqual(expectedDeferredBatchIds());
    expect(deferred).toContain('workflow');
    expect(deferred).not.toContain('memory');

    const onDemand = getOnDemandModuleIdsUnified(order, lookup);
    expect(onDemand).toEqual(expectedOnDemandIds());
    expect(onDemand).toContain('memory');
    expect(onDemand).toContain('mail');
    expect(onDemand).not.toContain('core');

    expect(getDestroyOrderUnified(order, lookup)).toEqual([...order].reverse());
  });

  it('isOnDemandSchedule 与定义层声明一致（25 个 ON_DEMAND）', () => {
    const { lookup } = descriptorLookup();
    const ids = Object.keys(MODULE_DEFINITIONS);
    const onDemandIds = ids.filter((id) => isOnDemandSchedule(id, lookup(id)));
    expect(onDemandIds.length).toBe(25);
    expect(new Set(onDemandIds)).toEqual(new Set(expectedOnDemandIds()));
    expect(isOnDemandSchedule('core', lookup('core'))).toBe(false);
    expect(isOnDemandSchedule('mail', lookup('mail'))).toBe(true);
  });

  it('fail-fast：描述符缺 schedule / 定义缺声明 / 顺序重复、缺失、未知', () => {
    expect(() => resolveEffectiveSchedule('docs', undefined)).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('docs', {})).toThrow(
      /缺少描述符 schedule/
    );
    expect(() => resolveEffectiveSchedule('missing-module', undefined)).toThrow(
      /未在 MODULE_DEFINITIONS 中定义/
    );

    const validDefs = {
      a: { schedule: { priority: ModuleLoadPriority.DEFERRED } },
    };
    expect(() => validateScheduleDeclarations(validDefs, ['a'])).not.toThrow();
    expect(() => validateScheduleDeclarations({ a: {} }, ['a'])).toThrow(
      /缺少 schedule 声明/
    );
    expect(() => validateScheduleDeclarations(validDefs, ['a', 'a'])).toThrow(
      /重复模块 id/
    );
    expect(() => validateScheduleDeclarations(validDefs, [])).toThrow(
      /未出现在 MODULE_INITIALIZATION_ORDER 中/
    );
    expect(() => validateScheduleDeclarations(validDefs, ['a', 'b'])).toThrow(
      /未定义模块 id/
    );
  });
});

interface FakeRegistry {
  registered: string[];
  initialized: string[];
  destroyed: string[];
  all: Map<string, ModuleDefinition>;
}

describe('A4-3/A4-4 ModuleInitializer 接入（与旧路径对拍）', () => {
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
      // 统一调度查询经描述符读取 schedule（与真实 ModuleRegistry 同口径投影）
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

  it('initializeEssentialModules 顺序与定义层 CRITICAL 集合一致', async () => {
    init.registerAllModules();
    await init.initializeEssentialModules();
    expect(calls.initialized).toEqual(expectedEssentialIds());
    expect(calls.initialized.length).toBe(23);
  });

  it('initializeAllModules / destroyAllModules 顺序与旧路径一致，session 后置钩子触发一次', async () => {
    init.registerAllModules();
    await init.initializeAllModules();
    expect(calls.initialized).toEqual([...MODULE_INITIALIZATION_ORDER]);
    expect(gatewayCalls).toBe(1);

    await init.destroyAllModules();
    expect(calls.destroyed).toEqual([...MODULE_INITIALIZATION_ORDER].reverse());
  });

  it('scheduleDeferredModules 批次与旧 deferred 集合一致；禁用模块仍被跳过', () => {
    const originalSchedule = deferredLoader.schedule;
    let scheduledIds: string[] = [];
    deferredLoader.schedule = ((ids: string[]) => {
      scheduledIds = [...ids];
    }) as typeof deferredLoader.schedule;
    try {
      init.registerAllModules({ disabled: ['docs'] });
      init.scheduleDeferredModules();
      expect(scheduledIds).toEqual(
        expectedDeferredBatchIds().filter((id) => id !== 'docs')
      );
      expect(calls.registered).not.toContain('docs');
    } finally {
      deferredLoader.schedule = originalSchedule;
    }
  });

  it('requestOnDemandModule 经描述符判定：非 ON_DEMAND 模块仍拒绝', async () => {
    init.registerAllModules();
    await expect(init.requestOnDemandModule('core')).rejects.toMatchObject({
      code: 'MODULE_NOT_ON_DEMAND',
    });
  });
});
