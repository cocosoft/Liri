/**
 * 模块注册表
 * 统一管理所有模块的注册、查找和依赖解析
 */

import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
// 错误码表本体在内核（core 层）；这里经 `error` 模块桶转出 —— 单点出口，R03-002 口径
import { ErrorCodes } from '@openliri/infra/error';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
// 2026-09-30（台账 D-131，CS01 归一化）：`BootstrapOptions` **单一来源 = `core/di/types.ts`**
// （原在本文件重复声明，二者结构需人工同步 —— D-127 实测"仅改一处即触发 3 处 TS 报错"）
import type { BootstrapOptions } from '@openliri/kernel';
import {
  ModuleCategory,
  type ModuleDefinition,
  initRegistry,
} from './moduleTypes';
import type { ModuleEnablementConfig } from './moduleEnablement';
import { ModuleEnablement } from './moduleEnablement';
import { MODULE_DEFINITIONS } from './ModuleDefinitions';
import {
  fromModuleDefinition,
  type UnifiedLifecycleDescriptor,
} from './lifecycleDescriptor';
import { isBuiltinModulePluginHostManaged } from './builtinModulePluginHostSwitch';
import { resolveBuiltinModuleLifecyclePort } from './builtinModuleLifecyclePort';

const logger = getLogger('modules:moduleRegistry');

export { ModuleCategory, type ModuleDefinition };

/**
 * DI 容器最小接口
 * 定义 ModuleRegistry 对 DIContainer 的依赖契约，避免与 core/ 的循环依赖。
 * DIContainer 类隐式满足此接口（duck typing）。
 */
interface DIContainerLike {
  resolve<T>(name: string): T;
  registerInstance<T>(name: string, instance: T): void;
  setResolveFallback(fn: (name: string) => unknown | undefined): void;
}

/**
 * 模块注册表类
 *
 * @internal DIContainer.bootstrap() 的实现细节，外部不应直接操作。
 *   外部代码统一使用 getDIContainer() API；ModuleRegistry 仅作为
 *   DIContainer 的模块元数据 + 实例注册载体存在（见 core/di/DIContainer.ts）。
 *   @deprecated 语义已移除：该模块并非"废弃"，而是明确降级为内部实现。
 */
export class ModuleRegistry {
  private static instance: ModuleRegistry;
  private modules: Map<string, ModuleDefinition> = new Map();
  /** A4-2：统一生命周期描述符只读并行缓存（与 modules 同生命周期） */
  private lifecycleDescriptors = new Map<string, UnifiedLifecycleDescriptor>();
  private initializedModules: Set<string> = new Set();
  /** 并发 initialize(moduleId) 单飞表：避免共享依赖被两个调用者同时初始化/激活 */
  private initializingModules = new Map<string, Promise<void>>();
  private container: DIContainerLike | null = null;
  /** 模块启停配置（entry 层在 bootstrap 前注入；未注入 ⇒ 全启用） */
  private moduleEnablementConfig: ModuleEnablementConfig | undefined;

  /**
   * 获取单例实例
   */
  public static getInstance(): ModuleRegistry {
    if (!ModuleRegistry.instance) {
      ModuleRegistry.instance = new ModuleRegistry();
    }
    return ModuleRegistry.instance;
  }

  /**
   * 绑定 DI 容器
   * 将所有已注册模块同步到容器中，后续注册的模块也会自动注册到容器。
   * 同时设置回退解析器，使 DIContainer 可通过 ModuleRegistry 查找模块实例。
   */
  public useContainer(diContainer: DIContainerLike): void {
    this.container = diContainer;

    // 双向桥接：DIContainer → ModuleRegistry
    // 当 DIContainer.resolve() 找不到服务时，回退到 ModuleRegistry 查找模块实例
    diContainer.setResolveFallback((name: string) => {
      const module = this.modules.get(name);
      return module?.instance;
    });

    // 将已有模块同步到 DI 容器
    for (const module of this.modules.values()) {
      this.registerWithContainer(module);
    }
  }

  /**
   * 将模块实例注册到 DI 容器
   * 仅注册有实际实例（module.instance）的模块，避免污染 DI 容器。
   * 无实例的纯元数据模块通过 resolveFallback 回退查找。
   */
  private registerWithContainer(module: ModuleDefinition): void {
    if (!this.container || !module.instance) return;

    try {
      this.container.registerInstance(module.id, module.instance);
    } catch (e) {
      logger.warn('模块实例注册到 DI 容器失败，跳过', {
        moduleId: module.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 注册模块
   */
  public register(module: ModuleDefinition): void {
    if (this.modules.has(module.id)) {
      throw new AppError(
        ErrorCodes.INTERNAL.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'MODULE_ALREADY_EXISTS',
        { moduleId: module.id }
      );
    }

    this.modules.set(module.id, module);
    this.lifecycleDescriptors.set(module.id, fromModuleDefinition(module));
    this.registerWithContainer(module);
  }

  /** A4-2：只读查询统一生命周期描述符（未注册返回 undefined） */
  public getLifecycleDescriptor(
    moduleId: string
  ): UnifiedLifecycleDescriptor | undefined {
    return this.lifecycleDescriptors.get(moduleId);
  }

  /** A4-2：全部已注册模块的统一生命周期描述符（只读副本） */
  public getLifecycleDescriptors(): Map<string, UnifiedLifecycleDescriptor> {
    return new Map(this.lifecycleDescriptors);
  }

  /**
   * 查找模块
   */
  public find(id: string): ModuleDefinition | undefined {
    return this.modules.get(id);
  }

  /**
   * 获取所有模块
   */
  public getAllModules(): ModuleDefinition[] {
    return Array.from(this.modules.values());
  }

  /**
   * 按分类获取模块
   */
  public getModulesByCategory(category: ModuleCategory): ModuleDefinition[] {
    return this.getAllModules().filter(
      (module) => module.category === category
    );
  }

  /**
   * 解析模块依赖
   */
  public resolveDependencies(moduleId: string): ModuleDefinition[] {
    const module = this.find(moduleId);
    if (!module) {
      throw new AppError(
        ErrorCodes.ENTITY_NOT_FOUND.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'MODULE_NOT_FOUND',
        { moduleId }
      );
    }

    const dependencies: ModuleDefinition[] = [];
    const visited = new Set<string>();

    const resolve = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);

      const depModule = this.find(id);
      if (!depModule) {
        throw new AppError(
          ErrorCodes.ENTITY_NOT_FOUND.message,
          ErrorCategory.VALIDATION,
          ErrorSeverity.MEDIUM,
          'DEP_MODULE_NOT_FOUND',
          { moduleId: id }
        );
      }

      // 递归解析依赖
      depModule.dependencies.forEach((depId) => resolve(depId));

      dependencies.push(depModule);
    };

    module.dependencies.forEach((depId) => resolve(depId));

    return dependencies;
  }

  /**
   * 初始化模块
   */
  public async initialize(moduleId: string): Promise<void> {
    if (this.initializedModules.has(moduleId)) {
      return; // 已经初始化
    }
    const inFlight = this.initializingModules.get(moduleId);
    if (inFlight) {
      return inFlight;
    }

    const task = this.initializeOnce(moduleId).finally(() => {
      if (this.initializingModules.get(moduleId) === task) {
        this.initializingModules.delete(moduleId);
      }
    });
    this.initializingModules.set(moduleId, task);
    return task;
  }

  private async initializeOnce(moduleId: string): Promise<void> {
    const module = this.find(moduleId);
    if (!module) {
      throw new AppError(
        ErrorCodes.ENTITY_NOT_FOUND.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'MODULE_NOT_FOUND',
        { moduleId }
      );
    }

    // 先初始化依赖模块（递归调用同样走单飞表，共享依赖只执行一次）
    const dependencies = this.resolveDependencies(moduleId);
    for (const dep of dependencies) {
      await this.initialize(dep.id);
    }

    // 初始化当前模块
    if (module.initialize) {
      await module.initialize();
    }

    // A4-0/A4-2/A6-4-4：模块就绪钩子（onReady）经统一生命周期描述符驱动；
    // 已切换批次由 PluginHost 生命周期端口执行（旧入口在端口未注入时回退）；
    // 失败隔离，不阻断启动。
    const descriptor = this.lifecycleDescriptors.get(moduleId);
    if (descriptor) {
      if (isBuiltinModulePluginHostManaged(moduleId)) {
        const port = resolveBuiltinModuleLifecyclePort();
        if (port) {
          try {
            await port.activate(descriptor);
          } catch (error) {
            logger.warning(
              `模块 ${moduleId} 经 PluginHost 激活失败（已隔离，不阻断启动）`,
              { error: error instanceof Error ? error.message : String(error) }
            );
          }
        } else if (descriptor.onReady) {
          await this.invokeIsolatedModuleHook(
            moduleId,
            'onReady',
            descriptor.onReady
          );
        }
      } else if (descriptor.onReady) {
        await this.invokeIsolatedModuleHook(
          moduleId,
          'onReady',
          descriptor.onReady
        );
      }
    }

    this.initializedModules.add(moduleId);
  }

  /** 执行模块生命周期钩子（失败隔离：记录 warning，不阻断调用方） */
  private async invokeIsolatedModuleHook(
    moduleId: string,
    hookName: 'onReady' | 'onDestroy',
    hook: () => Promise<void> | void
  ): Promise<void> {
    try {
      await hook();
    } catch (error) {
      logger.warning(
        hookName === 'onReady'
          ? `模块 onReady 失败（已隔离，不阻断启动）: ${moduleId}`
          : `模块 onDestroy 失败（已隔离）: ${moduleId}`,
        { error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  /**
   * 从 DI 容器解析模块实例
   * 如果容器已绑定，优先使用容器解析；否则返回 module.instance
   */
  public resolveModule<T = unknown>(moduleId: string): T | undefined {
    if (this.container) {
      try {
        return this.container.resolve<T>(moduleId);
      } catch {
        return undefined;
      }
    }

    const module = this.find(moduleId);
    return module?.instance as T | undefined;
  }

  /**
   * 销毁模块
   */
  public async destroy(moduleId: string): Promise<void> {
    const module = this.find(moduleId);
    if (!module) {
      throw new AppError(
        ErrorCodes.ENTITY_NOT_FOUND.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'MODULE_NOT_FOUND',
        { moduleId }
      );
    }

    if (module.destroy) {
      logger.info(`销毁模块: ${module.displayName}`);
      await module.destroy();
    }

    // A4-0/A4-2/A6-4-4：模块销毁钩子（onDestroy）经统一生命周期描述符驱动；
    // 已切换批次交给 PluginHost 端口（映射 destroy，含 onDispose 释放）；
    // 旧入口在端口未注入时回退；失败隔离，不阻断后续销毁。
    const descriptor = this.lifecycleDescriptors.get(moduleId);
    if (descriptor) {
      if (isBuiltinModulePluginHostManaged(moduleId)) {
        const port = resolveBuiltinModuleLifecyclePort();
        if (port) {
          try {
            await port.deactivate(moduleId);
          } catch (error) {
            logger.warning(
              `模块 ${moduleId} 经 PluginHost 注销失败（已隔离）`,
              { error: error instanceof Error ? error.message : String(error) }
            );
          }
        } else if (descriptor.onDestroy) {
          await this.invokeIsolatedModuleHook(
            moduleId,
            'onDestroy',
            descriptor.onDestroy
          );
        }
      } else if (descriptor.onDestroy) {
        await this.invokeIsolatedModuleHook(
          moduleId,
          'onDestroy',
          descriptor.onDestroy
        );
      }
    }

    this.initializedModules.delete(moduleId);
  }

  /**
   * 获取模块统计信息
   */
  public getStatistics(): {
    total: number;
    initialized: number;
    byCategory: Record<ModuleCategory, number>;
  } {
    const modules = this.getAllModules();
    const byCategory = {} as Record<ModuleCategory, number>;

    // 初始化分类统计
    Object.values(ModuleCategory).forEach((category) => {
      byCategory[category as ModuleCategory] = 0;
    });

    modules.forEach((module) => {
      byCategory[module.category]++;
    });

    return {
      total: modules.length,
      initialized: this.initializedModules.size,
      byCategory,
    };
  }

  /**
   * 注入模块启停配置（A1；由 entry 层在 `bootstrap()` 前调用）
   * @param config 来自 startup 配置的 `modules` 段；未调用或 undefined ⇒ 全启用
   */
  public configureModuleEnablement(
    config: ModuleEnablementConfig | undefined
  ): void {
    this.moduleEnablementConfig = config;
  }

  /**
   * 导出当前模块启停状态快照（供 HTTP `/v1/app/info` 暴露给前端）。
   * 未注入配置 ⇒ 全部启用；解析规则与 `bootstrap()` 同源（`ModuleEnablement`）。
   */
  public getModuleEnablementSnapshot(): {
    enabled: string[];
    disabled: string[];
  } {
    const allIds = Object.keys(MODULE_DEFINITIONS);
    const resolved = ModuleEnablement.resolve(
      this.moduleEnablementConfig,
      allIds
    );
    return {
      enabled: resolved.getEnabledModuleIds(),
      disabled: resolved.getDisabledModuleIds(),
    };
  }

  /**
   * 启动模块系统（统一入口）
   *
   * 封装完整的模块系统启动流程：
   * 1. 注册所有模块到注册表
   * 2. 初始化必需模块（CRITICAL 优先级）
   * 3. 在后台调度延迟模块的异步加载
   *
   * 使用方式（main.ts 入口处）：
   *
   *   import { moduleRegistry } from './modules/ModuleRegistry';
   *   import { getDIContainer } from '@openliri/kernel';
   *   await moduleRegistry.bootstrap(getDIContainer(), { mode: 'repl' });
   *
   * 为避免循环依赖，容器实例通过参数传入而非顶层导入获取。
   * DIContainer.bootstrap() 内部调用此方法时传递自身引用。
   *
   * @param container - DI 容器实例
   * @param options - 启动选项（模式、调试标志等）
   */
  public async bootstrap(
    container: DIContainerLike,
    options?: BootstrapOptions
  ): Promise<void> {
    initRegistry(this);
    const moduleInitializerModule = await import('./ModuleInitializer');
    moduleInitializerModule.moduleInitializer.registerAllModules(
      this.moduleEnablementConfig
    );

    this.useContainer(container);

    // 初始化环境（startup.yaml → 配置系统 → 数据目录 → 优雅关闭）
    // 此步骤在模块初始化之前执行，确保配置系统就绪
    if (options?.skipEnvInit !== true) {
      await this.initializeEnvironment(options?.initializeEnvironment);
    }

    // 初始化必需模块（CRITICAL 优先级）
    await moduleInitializerModule.moduleInitializer.initializeEssentialModules();

    // 在后台调度延迟模块的异步加载
    moduleInitializerModule.moduleInitializer.scheduleDeferredModules();
  }

  /**
   * 初始化运行环境（**回调由入口注入**）
   *
   * 封装环境初始化逻辑：startup.yaml 加载 / 配置系统启用 / 数据目录确保 / 优雅关闭注册。
   * ⚠️ 工具/插件/命令/监控/模型管理/Gateway 等**模块级**初始化由各模块 `initialize()`
   * 生命周期管理，不属环境初始化范畴。
   * 2026-09-30（台账 D-127，`R00-003` ⑤）：原实现**动态导入** `entrypoints/init` ⇒
   * `modules -> entrypoints` 跨层引用；改由入口注入回调 ⇒ 层向合法、时序不变。
   */
  private async initializeEnvironment(
    init?: (() => Promise<void>) | undefined
  ): Promise<void> {
    if (!init) return; // 未注入 ⇒ 跳过（调用方自行初始化）
    try {
      await init();
    } catch (error) {
      logger.warning('环境初始化失败（非致命）', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// 2026-09-30（台账 D-131，CS01 归一化）：`BootstrapOptions` 原在本文件与 `core/di/types.ts`
// **重复声明**（结构须人工保持一致，D-127 实测仅改一处即触发 3 处 `TS2353`/`TS2339`）
// ⇒ 已归一化为**单一来源**，本文件改为**导入**（见文件头 import），此处不再声明。

/**
 * 全局模块注册表实例
 *
 * @internal DIContainer.bootstrap() 内部使用；外部统一走 getDIContainer()。
 */
export const moduleRegistry = ModuleRegistry.getInstance();
