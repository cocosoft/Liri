/**
 * A6-1-2d 收尾回归：office 单域禁用后的启停行为
 *
 * 锁定（真实 MODULE_DEFINITIONS + ModuleEnablement + ModuleInitializer，仅注册表为 fake）：
 * - 禁用 doc / mail / calendar 任一域后，另两域仍注册、可初始化；
 * - 基座（CRITICAL 必需模块）仍可完成启动；
 * - 被禁域显式 fail-fast（MODULE_DISABLED），不静默加载。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { ModuleInitializer } from '../../src/modules/ModuleInitializer';
import {
  initRegistry,
  getRegistry,
  ModuleCategory,
  type ModuleDefinition,
} from '../../src/modules/moduleTypes';
import { deferredLoader } from '@openliri/kernel/LazyModuleStrategy';
import { fromModuleDefinition } from '../../src/modules/lifecycleDescriptor';
import { ModuleEnablement } from '../../src/modules/moduleEnablement';

const OFFICE_DOMAINS = ['doc', 'mail', 'calendar'] as const;
type OfficeDomain = (typeof OFFICE_DOMAINS)[number];

interface RegistryCalls {
  registered: string[];
  initialized: string[];
  destroyed: string[];
  all: Map<string, ModuleDefinition>;
}

function makeFakeRegistry(): RegistryCalls {
  const calls: RegistryCalls = {
    registered: [],
    initialized: [],
    destroyed: [],
    all: new Map(),
  };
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
    getStatistics(): {
      total: number;
      initialized: number;
      byCategory: Record<ModuleCategory, number>;
    } {
      return {
        total: calls.all.size,
        initialized: calls.initialized.length,
        byCategory: {} as Record<ModuleCategory, number>,
      };
    },
  };
  initRegistry(fake);
  return calls;
}

function otherDomains(disabled: OfficeDomain): OfficeDomain[] {
  return OFFICE_DOMAINS.filter((id) => id !== disabled);
}

const previousRegistry = (() => {
  try {
    return getRegistry();
  } catch {
    return undefined;
  }
})();

afterAll(() => {
  if (previousRegistry) {
    initRegistry(previousRegistry as never);
  }
});

describe('A6-1-2d office 单域禁用回归', () => {
  for (const disabled of OFFICE_DOMAINS) {
    it(`启用解析：disabled=['${disabled}'] 时另两域与基座仍启用`, () => {
      const enablement = ModuleEnablement.resolve({ disabled: [disabled] });

      expect(enablement.getDisabledModuleIds()).toEqual([disabled]);
      for (const domain of OFFICE_DOMAINS) {
        expect(enablement.isEnabled(domain)).toBe(domain !== disabled);
      }
      expect(enablement.isEnabled('core')).toBe(true);
      expect(enablement.isEnabled('infrastructure')).toBe(true);
      expect(enablement.isEnabled('tools')).toBe(true);
    });

    it(`启动装配：disabled=['${disabled}'] 时被禁域 fail-fast、另两域可按需初始化、基座 essential 正常启动`, async () => {
      const calls = makeFakeRegistry();
      const init = new ModuleInitializer();

      init.registerAllModules({ disabled: [disabled] });

      expect(calls.registered).not.toContain(disabled);
      expect(calls.registered).toContain('core');
      expect(calls.registered).toContain('infrastructure');
      expect(calls.registered).toContain('modules');
      for (const id of otherDomains(disabled)) {
        expect(calls.registered).toContain(id);
      }
      expect(init.isModuleEnabled(disabled)).toBe(false);

      // 被禁域显式失败（不静默加载）
      await expect(init.initializeModule(disabled)).rejects.toMatchObject({
        code: 'MODULE_DISABLED',
      });
      await expect(init.lazyInitializeModule(disabled)).rejects.toMatchObject({
        code: 'MODULE_DISABLED',
      });

      // 基座 essential 启动不受影响
      await init.initializeEssentialModules();
      expect(calls.initialized).toContain('core');
      expect(calls.initialized).toContain('infrastructure');
      expect(calls.initialized).not.toContain(disabled);
      if (disabled !== 'doc') {
        // doc 是 CRITICAL 必需模块：doc 未被禁用时应随基座启动
        expect(calls.initialized).toContain('doc');
      }
      expect(init.getModuleState('core')?.status).toBe('initialized');

      // 另两域仍可按需初始化（doc 若已在 essential 启动则幂等返回）
      for (const id of otherDomains(disabled)) {
        await init.lazyInitializeModule(id);
        expect(calls.initialized).toContain(id);
      }
    });
  }

  it('禁用全部 office 域（doc/mail/calendar）时基座仍可启动', async () => {
    const calls = makeFakeRegistry();
    const init = new ModuleInitializer();

    init.registerAllModules({ disabled: [...OFFICE_DOMAINS] });

    for (const domain of OFFICE_DOMAINS) {
      expect(calls.registered).not.toContain(domain);
    }
    expect(calls.registered).toContain('core');

    await init.initializeEssentialModules();
    expect(calls.initialized).toContain('core');
    for (const domain of OFFICE_DOMAINS) {
      expect(calls.initialized).not.toContain(domain);
    }
  });

  it('禁用单域不影响 deferred 调度对其余模块的收集', () => {
    const originalSchedule = deferredLoader.schedule;
    let scheduledIds: string[] = [];
    deferredLoader.schedule = ((ids: string[]) => {
      scheduledIds = [...ids];
    }) as typeof deferredLoader.schedule;
    try {
      makeFakeRegistry();
      const init = new ModuleInitializer();
      init.registerAllModules({ disabled: ['doc'] });
      init.scheduleDeferredModules();

      expect(scheduledIds).not.toContain('doc');
      expect(scheduledIds).toContain('media');
    } finally {
      deferredLoader.schedule = originalSchedule;
    }
  });
});
