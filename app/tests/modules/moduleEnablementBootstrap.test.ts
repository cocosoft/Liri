/**
 * A1 启动注入装配单测：ModuleRegistry.configureModuleEnablement → bootstrap 传递配置
 *
 * 说明：bootstrap 依赖全局单例，本用例把 `moduleInitializer` 的注册/初始化/调度打桩为
 * 记录器（不产生真实注册与后台加载），只断言「注入的 modules 配置被原样传给
 * registerAllModules」——注册过滤本身在 moduleEnablementInitializer.test.ts 覆盖。
 */
import { describe, expect, it } from 'bun:test';
import {
  ModuleRegistry,
  moduleRegistry,
} from '../../src/modules/ModuleRegistry';
import { moduleInitializer } from '../../src/modules/ModuleInitializer';
import { getRegistry, initRegistry } from '../../src/modules/moduleTypes';

describe('ModuleRegistry.configureModuleEnablement → bootstrap 传递配置', () => {
  it('bootstrap 前注入 modules.disabled，注册阶段收到同一配置', async () => {
    const originalRegister = moduleInitializer.registerAllModules;
    const originalEssential = moduleInitializer.initializeEssentialModules;
    const originalSchedule = moduleInitializer.scheduleDeferredModules;

    let prevRegistry: unknown;
    try {
      prevRegistry = getRegistry();
    } catch {
      prevRegistry = undefined;
    }

    let capturedConfig: unknown;
    moduleInitializer.registerAllModules = (config) => {
      capturedConfig = config;
    };
    moduleInitializer.initializeEssentialModules = async () => {};
    moduleInitializer.scheduleDeferredModules = () => {};

    try {
      const registry = new ModuleRegistry();
      registry.configureModuleEnablement({ disabled: ['docs'] });
      const container = {
        resolve: () => undefined,
        registerInstance: () => {},
        setResolveFallback: () => {},
      } as unknown as Parameters<ModuleRegistry['bootstrap']>[0];

      await registry.bootstrap(container, { skipEnvInit: true });

      expect(capturedConfig).toEqual({ disabled: ['docs'] });
    } finally {
      moduleInitializer.registerAllModules = originalRegister;
      moduleInitializer.initializeEssentialModules = originalEssential;
      moduleInitializer.scheduleDeferredModules = originalSchedule;
      if (prevRegistry) {
        initRegistry(prevRegistry as never);
      } else {
        initRegistry(moduleRegistry);
      }
    }
  });
});
