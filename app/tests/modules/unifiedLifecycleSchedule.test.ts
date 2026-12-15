/**
 * A4-3 / A4-4 统一生命周期调度查询（描述符驱动 + 定义层声明）测试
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

describe('A4-4 定义层调度声明与统一查询', () => {
  it('全部 70 个模块声明 schedule，且与旧 kernel 策略表逐项一致（观察期对拍）', () => {
    const declaredIds = Object.keys(MODULE_DEFINITIONS);
    expect(declaredIds.length).toBe(70);
    for (const id of declaredIds) {
      const declaration = MODULE_DEFINITIONS[id]?.schedule;
      expect(declaration).toBeDefined();
      expect(declaration!.priority).toBe(getModulePriority(id));
      expect(declaration!.loadMode ?? DynamicLoadMode.BATCH).toBe(
        getModuleLoadMode(id)
      );
      if (declaration!.priority === ModuleLoadPriority.CRITICAL) {
        expect((declaration!.trigger ?? '').length).toBeGreaterThan(0);
      }
    }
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

  it('isOnDemandSchedule 与旧加载模式一致（25 个 ON_DEMAND）', () => {
    const { lookup } = descriptorLookup();
    const ids = Object.keys(MODULE_DEFINITIONS);
    const onDemandIds = ids.filter((id) => isOnDemandSchedule(id, lookup(id)));
    expect(onDemandIds.length).toBe(25);
    expect(new Set(onDemandIds)).toEqual(
      new Set(getOnDemandModuleIds([...MODULE_INITIALIZATION_ORDER]))
    );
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

  it('initializeEssentialModules 顺序与旧 essential 集合一致', async () => {
    init.registerAllModules();
    await init.initializeEssentialModules();
    expect(calls.initialized).toEqual(
      getEssentialModuleIds(MODULE_INITIALIZATION_ORDER)
    );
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
        getDeferredModuleIds(MODULE_INITIALIZATION_ORDER).filter(
          (id) => id !== 'docs'
        )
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
