/**
 * 模块初始化器
 * 统一管理模块的注册、初始化和生命周期
 */

import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
// 错误码表本体在内核（core 层）；这里经 `error` 模块桶转出 —— 单点出口，R03-002 口径
import { ErrorCodes } from '@openliri/infra/error';
import { type ModuleDefinition, getRegistry } from './moduleTypes';
/**
 * 模块初始化状态与结构子集的**类型归属**已下沉到 `moduleStateTypes`
 * （避免与 `startupSurfaceProbe` 互相 import ⇒ `madge --circular` 基线=0 被打破）。
 */
import type { ModuleInitializationState } from './moduleStateTypes';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
  validateModuleDependencies,
} from './ModuleDefinitions';
import {
  ModuleEnablement,
  type ModuleEnablementConfig,
} from './moduleEnablement';
import {
  deferredLoader,
  requestModule,
  DeferredLoadState,
} from '@openliri/kernel/LazyModuleStrategy';
import {
  assertUnifiedScheduleConsistency,
  getEssentialModuleIdsUnified,
  getDeferredModuleIdsUnified,
  getOnDemandModuleIdsUnified,
  getDestroyOrderUnified,
  getInitializationOrderUnified,
  isOnDemandSchedule,
  type DescriptorLookup,
  type ScheduleCarrier,
} from './unifiedLifecycleSchedule';
// 2026-09-30 改走 core 门面（A3 倒挂收口）：原 `../performance/StartupProfiler`（core → infra 倒挂）
import {
  profilePhaseStart,
  profilePhaseEnd,
} from '@openliri/kernel/profilerFacade.js';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
const logger = getLogger('modules:moduleInitializer');

/**
 * A4-3：从已注册描述符读取调度参数的查询入口（real registry 均实现
 * `getLifecycleDescriptor`；A1 单测的 fake registry 需提供同方法）。
 */
const lookupUnifiedDescriptor: DescriptorLookup = (moduleId) => {
  const registry = getRegistry() as unknown as {
    getLifecycleDescriptor?: (id: string) => ScheduleCarrier | undefined;
  };
  return registry.getLifecycleDescriptor?.(moduleId);
};

/**
 * 模块初始化器类
 */
export class ModuleInitializer {
  private static instance: ModuleInitializer;
  private initializationStates: Map<string, ModuleInitializationState> =
    new Map();
  private initializationPromise?: Promise<void>;
  /** 断点 9 修复（2026-08-14 排查）：registerAllModules 防重入标记
   *  （对齐 initializeAllModules 的 initializationPromise 保护，日志曾现重复执行） */
  private _modulesRegistered = false;
  /** 运行期启停解析器（A1）；未注入配置时默认全启 */
  private enablement: ModuleEnablement | null = null;
  private lastEnablementConfig?: ModuleEnablementConfig;

  /**
   * 获取单例实例
   */
  public static getInstance(): ModuleInitializer {
    if (!ModuleInitializer.instance) {
      ModuleInitializer.instance = new ModuleInitializer();
    }
    return ModuleInitializer.instance;
  }

  /**
   * 查询模块是否启用（未注入启停配置时默认全部启用）
   */
  public isModuleEnabled(moduleId: string): boolean {
    return this.enablement ? this.enablement.isEnabled(moduleId) : true;
  }

  /**
   * 当前被禁用的模块 id 列表（未注入配置时为空）
   */
  public getDisabledModuleIds(): string[] {
    return this.enablement ? this.enablement.getDisabledModuleIds() : [];
  }

  private throwModuleDisabled(moduleId: string): never {
    throw new AppError(
      ErrorCodes.INVALID_STATE.message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'MODULE_DISABLED',
      { moduleId }
    );
  }

  /**
   * 注册所有模块
   * @param config 模块启停配置（由 entry 层注入；未提供 ⇒ 全启用）
   */
  public registerAllModules(config?: ModuleEnablementConfig): void {
    if (this._modulesRegistered) {
      logger.warn('registerAllModules: 已注册过，跳过重复执行', {
        registrySize: getRegistry().getStatistics().total,
      });
      return;
    }
    logger.info('开始注册所有模块...');

    // A4-3：统一调度清单一致性校验（未知/重复/顺序缺失 ⇒ fail-fast）
    assertUnifiedScheduleConsistency();

    // 验证模块依赖关系
    const validation = validateModuleDependencies();
    if (!validation.valid) {
      logger.error('模块依赖关系验证失败:', { errors: validation.errors });
      throw new AppError(
        ErrorCodes.INVALID_STATE.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'MODULE_DEP_VALIDATION_FAILED',
        { errors: validation.errors }
      );
    }

    // 解析启停配置（未知 id / 冲突 / 不可禁用 / 硬依赖冲突 ⇒ fail-fast）
    this.lastEnablementConfig = config ?? this.lastEnablementConfig;
    const enablement = ModuleEnablement.resolve(
      this.lastEnablementConfig,
      Object.keys(MODULE_DEFINITIONS)
    );
    this.enablement = enablement;
    this._modulesRegistered = true;

    // 仅注册启用模块（禁用模块不进注册表、不进状态表）
    let registeredCount = 0;
    for (const definition of Object.values(MODULE_DEFINITIONS)) {
      if (!enablement.isEnabled(definition.id)) continue;
      try {
        getRegistry().register(definition);
        this.initializationStates.set(definition.id, { status: 'pending' });
        registeredCount++;
      } catch (error) {
        logger.error(`注册模块失败: ${definition.id}`, { error });
        throw error;
      }
    }

    const disabledIds = enablement.getDisabledModuleIds();
    logger.info(
      `模块注册完成，共注册 ${registeredCount} 个模块` +
        (disabledIds.length > 0
          ? `（已禁用 ${disabledIds.length} 个: ${disabledIds.join(', ')}）`
          : '')
    );
  }

  /**
   * 初始化所有模块
   */
  public async initializeAllModules(): Promise<void> {
    // 如果已经在初始化，返回同一个Promise
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    this.initializationPromise = this._initializeAllModules();
    return this.initializationPromise;
  }

  /**
   * 实际初始化方法
   */
  private async _initializeAllModules(): Promise<void> {
    logger.info('开始初始化所有模块...');
    const startTime = Date.now();

    try {
      // 按统一调度顺序初始化模块（仅启用模块；顺序按生效 orderIndex）
      const enabledOrder = MODULE_INITIALIZATION_ORDER.filter((moduleId) =>
        this.isModuleEnabled(moduleId)
      );
      for (const moduleId of getInitializationOrderUnified(
        enabledOrder,
        lookupUnifiedDescriptor
      )) {
        await this.initializeModule(moduleId);
      }

      const duration = Date.now() - startTime;
      logger.info(`所有模块初始化完成，耗时 ${duration}ms`);

      // 打印初始化统计信息
      this.printInitializationStats();
    } catch (error) {
      logger.error('模块初始化失败:', { error });
      throw error;
    }
  }

  /**
   * 初始化单个模块
   */
  public async initializeModule(moduleId: string): Promise<void> {
    const state = this.initializationStates.get(moduleId);
    if (!state) {
      if (MODULE_DEFINITIONS[moduleId] && !this.isModuleEnabled(moduleId)) {
        this.throwModuleDisabled(moduleId);
      }
      throw new AppError(
        ErrorCodes.ENTITY_NOT_FOUND.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'MODULE_NOT_REGISTERED',
        { moduleId }
      );
    }

    // 如果已经初始化或正在初始化，直接返回
    if (state.status === 'initialized') {
      return;
    }
    if (state.status === 'initializing') {
      // 等待初始化完成
      while (state.status === 'initializing') {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return;
    }

    // 设置初始化状态
    state.status = 'initializing';
    state.startTime = Date.now();

    try {
      logger.info(`初始化模块: ${moduleId}`);

      // 使用模块注册表的初始化方法
      await getRegistry().initialize(moduleId);

      // 模块初始化后置钩子：session 模块初始化后注册 CombinedSessionGateway
      if (moduleId === 'session') {
        await this._registerCombinedGateway();
      }

      // 更新状态
      state.status = 'initialized';
      state.endTime = Date.now();

      const duration = state.endTime - state.startTime;
      logger.info(`模块初始化完成: ${moduleId} (${duration}ms)`);
    } catch (error) {
      // 更新错误状态
      state.status = 'error';
      state.error = error as Error;
      state.endTime = Date.now();

      logger.error(`模块初始化失败: ${moduleId}`, { error });
      throw error;
    }
  }

  /**
   * 销毁所有模块
   */
  public async destroyAllModules(): Promise<void> {
    logger.info('开始销毁所有模块...');
    const startTime = Date.now();

    try {
      // 按统一调度逆序销毁模块（仅启用模块）
      const enabledOrder = MODULE_INITIALIZATION_ORDER.filter((moduleId) =>
        this.isModuleEnabled(moduleId)
      );
      const reverseOrder = getDestroyOrderUnified(
        enabledOrder,
        lookupUnifiedDescriptor
      );

      for (const moduleId of reverseOrder) {
        await this.destroyModule(moduleId);
      }

      const duration = Date.now() - startTime;
      logger.info(`所有模块销毁完成，耗时 ${duration}ms`);
    } catch (error) {
      logger.error('模块销毁失败:', { error });
      throw error;
    }
  }

  /**
   * 销毁单个模块
   */
  public async destroyModule(moduleId: string): Promise<void> {
    const state = this.initializationStates.get(moduleId);
    if (!state || state.status !== 'initialized') {
      return; // 未初始化或已经销毁
    }

    try {
      logger.info(`销毁模块: ${moduleId}`);

      // 使用模块注册表的销毁方法
      await getRegistry().destroy(moduleId);

      // 更新状态
      state.status = 'pending';
      delete state.startTime;
      delete state.endTime;
      delete state.error;

      logger.info(`模块销毁完成: ${moduleId}`);
    } catch (error) {
      logger.error(`模块销毁失败: ${moduleId}`, { error });
      throw error;
    }
  }

  /**
   * 获取模块初始化状态
   */
  public getModuleState(
    moduleId: string
  ): ModuleInitializationState | undefined {
    return this.initializationStates.get(moduleId);
  }

  /**
   * 获取所有模块初始化状态
   */
  public getAllModuleStates(): Record<string, ModuleInitializationState> {
    const states: Record<string, ModuleInitializationState> = {};

    for (const [moduleId, state] of this.initializationStates) {
      states[moduleId] = { ...state };
    }

    return states;
  }

  /**
   * 检查所有模块是否已初始化
   */
  public isAllModulesInitialized(): boolean {
    for (const state of this.initializationStates.values()) {
      if (state.status !== 'initialized') {
        return false;
      }
    }
    return true;
  }

  /**
   * 打印初始化统计信息
   */
  private printInitializationStats(): void {
    const stats = getRegistry().getStatistics();
    const states = this.getAllModuleStates();

    let totalDuration = 0;
    for (const state of Object.values(states)) {
      if (state.status === 'initialized' && state.startTime && state.endTime) {
        totalDuration += state.endTime - state.startTime;
      }
    }

    logger.info(
      `${stats.initialized}/${stats.total} 模块已初始化 (${totalDuration}ms)`
    );
  }

  /**
   * 初始化必需模块（仅 CRITICAL 优先级模块）
   * 用于启动阶段快速完成核心依赖加载，减少启动时间
   */
  public async initializeEssentialModules(): Promise<void> {
    logger.info('开始初始化必需模块...');
    const startTime = Date.now();

    const enabledOrder = MODULE_INITIALIZATION_ORDER.filter((moduleId) =>
      this.isModuleEnabled(moduleId)
    );
    const essentialIds = getEssentialModuleIdsUnified(
      enabledOrder,
      lookupUnifiedDescriptor
    );

    profilePhaseStart('essential_modules_init');

    try {
      for (const moduleId of essentialIds) {
        const tracePhase = `init:${moduleId}`;
        profilePhaseStart(tracePhase);

        await this.initializeModule(moduleId);

        profilePhaseEnd(tracePhase);
      }

      const duration = Date.now() - startTime;
      profilePhaseEnd('essential_modules_init');
      logger.info(`必需模块初始化完成，耗时 ${duration}ms`);

      this.printInitializationStats();
    } catch (error) {
      logger.error('必需模块初始化失败:', { error });
      throw error;
    }
  }

  /**
   * 初始化指定的单个模块（按需加载）
   * 用于延迟加载场景，确保模块及其依赖被正确初始化
   */
  public async lazyInitializeModule(moduleId: string): Promise<void> {
    if (MODULE_DEFINITIONS[moduleId] && !this.isModuleEnabled(moduleId)) {
      this.throwModuleDisabled(moduleId);
    }
    const state = this.initializationStates.get(moduleId);
    if (!state) {
      logger.warning(`模块未注册，尝试按需注册: ${moduleId}`);
      return;
    }

    // 如果已经初始化，直接返回
    if (state.status === 'initialized') return;

    // 如果正在初始化，等待完成
    if (state.status === 'initializing') {
      while (state.status === 'initializing') {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return;
    }

    const tracePhase = `lazy:${moduleId}`;
    profilePhaseStart(tracePhase);

    await this.initializeModule(moduleId);

    profilePhaseEnd(tracePhase);
  }

  /**
   * 调度延迟模块的异步加载
   * 在 T2 分发完成后调用，在后台批次加载 DEFERRED + BATCH 模块。
   * ON_DEMAND 模块不会被后台加载，仅在首次请求时通过动态 import() 加载。
   *
   * @param batchSize - 每批次并发加载数，默认 3
   */
  public scheduleDeferredModules(batchSize = 3): void {
    const enabledOrder = MODULE_INITIALIZATION_ORDER.filter((moduleId) =>
      this.isModuleEnabled(moduleId)
    );
    const deferredIds = getDeferredModuleIdsUnified(
      enabledOrder,
      lookupUnifiedDescriptor
    );
    const onDemandIds = getOnDemandModuleIdsUnified(
      enabledOrder,
      lookupUnifiedDescriptor
    );

    if (deferredIds.length > 0) {
      deferredLoader.schedule(
        deferredIds,
        (moduleId) => this.lazyInitializeModule(moduleId),
        batchSize
      );
    }

    if (onDemandIds.length > 0) {
      logger.info(`按需模块已就绪: ${onDemandIds.length} 个`);
    }

    // P0（2026-10-20，`内核瘦身-方案.md` §P0）：启动面取证件（**默认关**，`LIRI_STARTUP_REPORT=1` 开启）。
    // 动态 import：探针不在启动热路径上；状态由**闭包注入**（探针不反向 import 本模块 ⇒ 无环）。
    void import('./startupSurfaceProbe.js').then((m) =>
      m.scheduleStartupSurfaceReport(() => this.getAllModuleStates())
    );
  }

  /**
   * 按需加载 ON_DEMAND 模式模块
   * 使用动态 import() 加载，重型依赖仅在首次请求时解析。
   * 与 scheduleDeferredModules 配合使用，onDemand 模块不会被后台加载。
   *
   * ⚠️ **G-C5 登记（2026-10-11，用户裁定「登记不删」）**：本方法**当前全仓零调用方**
   * （仅经 `modules/index.ts` 转出）⇒ ON_DEMAND 从未被触发；`security`/`sandbox` 又由
   * Bash 链**静态导入** ⇒ 懒加载意图现状下不生效。**保留**（CD07：关键域不删），
   * 触发条件与 reopen 条件见 `core/LazyModuleStrategy.ts` 的 `DYNAMIC_IMPORT_LOADERS` 头注。
   *
   * @param moduleId - 模块 ID
   * @returns 模块导出对象
   */
  public async requestOnDemandModule(moduleId: string): Promise<any> {
    if (MODULE_DEFINITIONS[moduleId] && !this.isModuleEnabled(moduleId)) {
      this.throwModuleDisabled(moduleId);
    }
    const state = this.initializationStates.get(moduleId);

    if (state && state.status === 'initialized') {
      return;
    }

    if (!isOnDemandSchedule(moduleId, lookupUnifiedDescriptor(moduleId))) {
      throw new AppError(
        ErrorCodes.INVALID_STATE.message,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'MODULE_NOT_ON_DEMAND',
        { moduleId, hint: '非 ON_DEMAND 模块，请使用 lazyInitializeModule' }
      );
    }

    const mod = await requestModule(moduleId);

    if (state && state.status === 'pending') {
      state.status = 'initialized';
      state.startTime = Date.now();
      state.endTime = Date.now();
    }

    return mod;
  }

  /**
   * 注册 CombinedSessionGateway 到 DI 容器
   * 在 session 模块初始化完成后调用，确保 gateway 实例可用于跨 Agent 会话聚合
   */
  private async _registerCombinedGateway(): Promise<void> {
    try {
      const { createCombinedGateway } =
        await import('@modules/session/gateway/index.js');
      const { getDIContainer } = await import('@openliri/kernel');
      const container = getDIContainer();

      if (!container.has('combinedSessionGateway')) {
        const combinedGateway = createCombinedGateway();
        container.registerInstance('combinedSessionGateway', combinedGateway);
        // 这里**只注册实例**，不调 initialize()：网关自身在各入口首次用到时懒引导
        // （CombinedSessionGateway.ensureReady → initialize）。启动期显式 initialize 会
        // 立刻 new 出第二个 SessionGateway（自带 storage / FTS 索引 / 崩溃恢复扫描），
        // 造成重复的分区聚合扫描与启动耗时；而"漏调 initialize"这一隐形前置条件也已由
        // 懒引导消除（原缺陷：只注册不初始化 ⇒ agents 恒空 ⇒ shared-context 写抛错被吞、读静默空）。
        logger.info('CombinedSessionGateway 已注册到 DI 容器（懒引导）');
      }
    } catch (e) {
      logger.warning('CombinedSessionGateway 注册失败（非致命）', e as Error);
    }
  }

  /**
   * 重置初始化状态
   */
  public reset(): void {
    this.initializationStates.clear();
    this.initializationPromise = undefined;

    // 重新注册所有模块
    this.registerAllModules();
  }
}

/**
 * 全局模块初始化器实例
 */
export const moduleInitializer = ModuleInitializer.getInstance();

/**
 * 便捷初始化函数
 */
export async function initializeModules(): Promise<void> {
  // 注册所有模块
  moduleInitializer.registerAllModules();

  // 初始化所有模块
  await moduleInitializer.initializeAllModules();
}

/**
 * 便捷销毁函数
 */
export async function destroyModules(): Promise<void> {
  await moduleInitializer.destroyAllModules();
}

/**
 * 检查模块初始化状态
 */
export function checkModuleInitialization(): {
  allInitialized: boolean;
  states: Record<string, ModuleInitializationState>;
} {
  return {
    allInitialized: moduleInitializer.isAllModulesInitialized(),
    states: moduleInitializer.getAllModuleStates(),
  };
}
