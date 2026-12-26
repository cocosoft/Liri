/**
 * A1 模块初始化器启停接入点单测
 *
 * 用独立的 fake registry 验证六个消费者触点：
 * 注册 / 批量初始化 / 单模块初始化 / 按需加载 / 延迟调度 / 销毁 / 完成统计。
 */
import { describe, expect, it, beforeEach } from 'bun:test';
import { ModuleInitializer } from '../../src/modules/ModuleInitializer';
import {
  initRegistry,
  ModuleCategory,
  type ModuleDefinition,
} from '../../src/modules/moduleTypes';
import { deferredLoader } from '@openliri/kernel/LazyModuleStrategy';
import { fromModuleDefinition } from '../../src/modules/lifecycleDescriptor';

interface FakeRegistry {
  registered: string[];
  initialized: string[];
  destroyed: string[];
  all: Map<string, ModuleDefinition>;
}

let calls: FakeRegistry;
let init: ModuleInitializer;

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
    // A4-3：统一调度查询经描述符读取 schedule（与真实 ModuleRegistry 同口径投影）
    getLifecycleDescriptor(moduleId: string) {
      const definition = calls.all.get(moduleId);
      return definition ? fromModuleDefinition(definition) : undefined;
    },
    getStatistics(): {
      total: number;
      initialized: number;
      byCategory: Record<ModuleCategory, number>;
    } {
      return {
        total: calls.all.size,
        initialized: 0,
        byCategory: {} as Record<ModuleCategory, number>,
      };
    },
  };
  initRegistry(fake);
  init = new ModuleInitializer();
});

describe('ModuleInitializer 启停接入点（A1）', () => {
  it('注册：禁用模块不进注册表/状态表；单模块/按需加载调用 ⇒ fail-fast', async () => {
    init.registerAllModules({ disabled: ['docs'] });

    expect(calls.registered).not.toContain('docs');
    expect(calls.registered.length).toBe(68);
    expect(init.getModuleState('docs')).toBeUndefined();
    expect(Object.keys(init.getAllModuleStates())).not.toContain('docs');
    expect(Object.keys(init.getAllModuleStates()).length).toBe(68);
    expect(init.isModuleEnabled('docs')).toBe(false);
    expect(init.getDisabledModuleIds()).toEqual(['docs']);

    await expect(init.initializeModule('docs')).rejects.toMatchObject({
      code: 'MODULE_DISABLED',
    });
    await expect(init.lazyInitializeModule('docs')).rejects.toMatchObject({
      code: 'MODULE_DISABLED',
    });
    await expect(init.requestOnDemandModule('docs')).rejects.toMatchObject({
      code: 'MODULE_DISABLED',
    });
  });

  it('initializeEssentialModules：跳过被禁用的 essential 模块（doc）', async () => {
    init.registerAllModules({ disabled: ['doc'] });
    await init.initializeEssentialModules();

    expect(calls.initialized).not.toContain('doc');
    expect(calls.initialized).toContain('core');
  });

  it('A6-2a：禁用 auto-reply ⇒ 不进注册表/不可初始化，基座 essential 仍正常启动', async () => {
    init.registerAllModules({ disabled: ['auto-reply'] });

    expect(calls.registered).not.toContain('auto-reply');
    expect(calls.registered).toContain('core');
    expect(init.isModuleEnabled('auto-reply')).toBe(false);

    await init.initializeEssentialModules();
    expect(calls.initialized).toContain('core');
    expect(calls.initialized).not.toContain('auto-reply');

    await expect(init.initializeModule('auto-reply')).rejects.toMatchObject({
      code: 'MODULE_DISABLED',
    });
    await expect(init.lazyInitializeModule('auto-reply')).rejects.toMatchObject(
      { code: 'MODULE_DISABLED' }
    );
  });

  for (const moduleId of ['docs', 'knowledge', 'buddy'] as const) {
    it(`A6-2b：禁用 ${moduleId} ⇒ 不进注册表/不可初始化，其余域与基座 essential 仍正常启动`, async () => {
      init.registerAllModules({ disabled: [moduleId] });

      expect(calls.registered).not.toContain(moduleId);
      expect(calls.registered).toContain('core');
      expect(init.isModuleEnabled(moduleId)).toBe(false);
      for (const other of ['docs', 'knowledge', 'buddy'] as const) {
        if (other === moduleId) continue;
        expect(calls.registered).toContain(other);
        expect(init.isModuleEnabled(other)).toBe(true);
      }

      await init.initializeEssentialModules();
      expect(calls.initialized).toContain('core');
      expect(calls.initialized).not.toContain(moduleId);

      await expect(init.initializeModule(moduleId)).rejects.toMatchObject({
        code: 'MODULE_DISABLED',
      });
      await expect(init.lazyInitializeModule(moduleId)).rejects.toMatchObject({
        code: 'MODULE_DISABLED',
      });
    });
  }

  it('批量初始化/销毁跳过禁用模块；禁用模块不计入完成判定', async () => {
    (
      init as unknown as { _registerCombinedGateway: () => Promise<void> }
    )._registerCombinedGateway = async () => {};

    init.registerAllModules({ disabled: ['docs'] });
    await init.initializeAllModules();

    expect(calls.initialized).not.toContain('docs');
    expect(calls.initialized).toContain('core');
    // A0-5 C-1 后 workflow 已入顺序表：启用集合（70 - 1 禁用）全部初始化 ⇒
    // 禁用模块不被当作「未完成」
    expect(calls.initialized).toContain('workflow');
    expect(init.isAllModulesInitialized()).toBe(true);

    await init.destroyAllModules();
    expect(calls.destroyed).not.toContain('docs');
    expect(calls.destroyed).toContain('core');
  });

  it('scheduleDeferredModules：禁用模块不进入后台批次', () => {
    const originalSchedule = deferredLoader.schedule;
    let scheduledIds: string[] = [];
    deferredLoader.schedule = ((ids: string[]) => {
      scheduledIds = [...ids];
    }) as typeof deferredLoader.schedule;
    try {
      init.registerAllModules({ disabled: ['docs'] });
      init.scheduleDeferredModules();

      expect(scheduledIds).not.toContain('docs');
      expect(scheduledIds).toContain('media');
    } finally {
      deferredLoader.schedule = originalSchedule;
    }
  });
});
