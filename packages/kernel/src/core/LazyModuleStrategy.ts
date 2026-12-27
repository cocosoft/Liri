/**
 * 模块按需加载基础设施（A4-4-3 收敛后）
 *
 * 2026-12-15（A4-4-3）：原 `LAZY_MODULE_STRATEGY` 策略表及纯调度查询函数已删除 ——
 * 调度声明单一事实源迁到 app 层 `ModuleDefinition.schedule` + `MODULE_INITIALIZATION_ORDER`
 * （见 `.trae/specs/a4-4-retire-legacy-schedule-entry-20261215.md`）。
 *
 * 本文件只保留与「按需动态加载」相关的基础设施与公共类型：
 * - `ModuleLoadPriority` / `DynamicLoadMode` 枚举（定义层与描述符复用）；
 * - `requestModule` / `hasDynamicImport`（经 `lazy/loaderRegistry.ts`，由宿主注入加载器）；
 * - `DeferredLoader` / `deferredLoader`（后台批次调度器）；
 * - `DeferredLoadState` 类型。
 */

// 2026-09-30 改走 core 门面（A3 倒挂收口）：原 `../performance/StartupProfiler`（core → infra 倒挂）
import { profilePhaseStart, profilePhaseEnd } from '../core/profilerFacade.js';
import { getLogger } from '../core/loggerFacade.js';
// P2（2026-10-23，core 独立包）：加载清单改由宿主推送注入 ⇒ 内核不再 import 上层模块，
// `bun:bundle` 也随之离开内核（清单的变体裁剪移到宿主侧生成时决定）。
import { hasLazyLoader, requireLazyLoader } from './lazy/loaderRegistry.js';
const logger = getLogger('modules:lazyModuleStrategy');

/**
 * 模块加载优先级
 */
export enum ModuleLoadPriority {
  /** 启动时必需加载 */
  CRITICAL = 'critical',
  /** 启动完成后延迟加载 */
  DEFERRED = 'deferred',
}

/**
 * 动态加载模式
 * BATCH：后台批次加载（当前行为），DEFERRED 模块在 T3 阶段按 3 个一批后台初始化
 * ON_DEMAND：首次按需加载，仅在功能被首次请求时才通过动态 import() 加载模块代码
 */
export enum DynamicLoadMode {
  /** 后台批次加载 */
  BATCH = 'batch',
  /** 首次按需加载 */
  ON_DEMAND = 'on_demand',
}

/**
 * 内存缓存，避免重复动态加载
 */
const dynamicModuleCache = new Map<string, any>();
const dynamicModuleLoading = new Map<string, Promise<any>>();

/**
 * 按需加载模块（仅 ON_DEMAND 模式使用）
 * 通过动态 import() 加载模块代码，确保重型依赖只在首次请求时解析。
 * 并发请求只会触发一次加载，其余等待同一结果。
 *
 * @param moduleId - 模块 ID
 * @returns 模块导出对象
 */
export async function requestModule(moduleId: string): Promise<any> {
  const cached = dynamicModuleCache.get(moduleId);
  if (cached) return cached;

  const inFlight = dynamicModuleLoading.get(moduleId);
  if (inFlight) return inFlight;

  // 执行路径：缺失 ⇒ AppError（CORE_LAZY_LOADER_NOT_REGISTERED），不静默返回 undefined
  const loader = requireLazyLoader(moduleId);

  const loadPromise = (async () => {
    const tracePhase = `on_demand:${moduleId}`;
    profilePhaseStart(tracePhase);

    try {
      logger.info(`按需动态加载模块: ${moduleId}`);
      const mod = await loader();
      dynamicModuleCache.set(moduleId, mod);
      logger.info(`按需动态加载完成: ${moduleId}`);
      return mod;
    } finally {
      dynamicModuleLoading.delete(moduleId);
      profilePhaseEnd(tracePhase);
    }
  })();

  dynamicModuleLoading.set(moduleId, loadPromise);
  return loadPromise;
}

/**
 * 检查模块是否有动态导入加载器配置（**能力查询**：变体缺席 ⇒ false，不抛错）
 */
export function hasDynamicImport(moduleId: string): boolean {
  return hasLazyLoader(moduleId);
}

/**
 * 延迟加载状态追踪
 */
export interface DeferredLoadState {
  moduleId: string;
  status: 'pending' | 'loading' | 'loaded' | 'error';
  error?: Error;
  startTime?: number;
  endTime?: number;
}

/**
 * 延迟加载调度器
 *
 * 在 T2 分发完成后，按优先级批次加载 DEFERRED 模块。
 * 使用 setImmediate 实现非阻塞调度，不影响主线程响应。
 */
export class DeferredLoader {
  private states: Map<string, DeferredLoadState> = new Map();
  private loadedCount = 0;
  private errorCount = 0;
  private scheduled = false;

  /**
   * 获取所有延迟加载模块的状态
   */
  getStates(): DeferredLoadState[] {
    return Array.from(this.states.values(), (state) => ({ ...state }));
  }

  /**
   * 获取已加载的模块数量
   */
  getLoadedCount(): number {
    return this.loadedCount;
  }

  /**
   * 获取加载失败的模块数量
   */
  getErrorCount(): number {
    return this.errorCount;
  }

  /**
   * 获取待加载的模块数量
   */
  getPendingCount(): number {
    return this.getStates().filter((s) => s.status === 'pending').length;
  }

  /**
   * 是否所有延迟模块已加载完成
   */
  isAllLoaded(): boolean {
    return (
      this.scheduled &&
      this.getStates().every((state) => state.status === 'loaded')
    );
  }

  /**
   * 注册并调度延迟加载
   *
   * @param deferredIds - 可延迟加载的模块 ID 列表
   * @param initializeFn - 模块初始化函数（接收模块 ID）
   * @param batchSize - 每批次并发加载数量，默认 3
   */
  schedule(
    deferredIds: string[],
    initializeFn: (moduleId: string) => Promise<void>,
    batchSize = 3
  ): void {
    if (this.scheduled) return;
    this.scheduled = true;

    for (const moduleId of deferredIds) {
      this.states.set(moduleId, { moduleId, status: 'pending' });
    }

    // 每批至少推进 1 个模块：非正/非有限 batchSize 兜底为 1，避免空批无限 setImmediate
    const effectiveBatchSize =
      Number.isFinite(batchSize) && batchSize >= 1
        ? Math.floor(batchSize)
        : 1;
    this.scheduleNextBatch(deferredIds, initializeFn, effectiveBatchSize, 0);
  }

  /**
   * 调度下一批延迟加载
   */
  private scheduleNextBatch(
    deferredIds: string[],
    initializeFn: (moduleId: string) => Promise<void>,
    batchSize: number,
    startIndex: number
  ): void {
    if (startIndex >= deferredIds.length) {
      return;
    }

    const batch = deferredIds.slice(startIndex, startIndex + batchSize);
    const batchNum = Math.floor(startIndex / batchSize) + 1;

    setImmediate(async () => {
      await Promise.all(
        batch.map((moduleId) => this.loadModule(moduleId, initializeFn))
      );

      this.scheduleNextBatch(
        deferredIds,
        initializeFn,
        batchSize,
        startIndex + batchSize
      );
    });
  }

  /**
   * 加载单个延迟模块
   */
  private async loadModule(
    moduleId: string,
    initializeFn: (moduleId: string) => Promise<void>
  ): Promise<void> {
    const state = this.states.get(moduleId);
    if (!state || state.status !== 'pending') return;

    state.status = 'loading';
    state.startTime = Date.now();

    const tracePhase = `deferred:${moduleId}`;
    profilePhaseStart(tracePhase);

    try {
      await initializeFn(moduleId);

      state.status = 'loaded';
      state.endTime = Date.now();
      this.loadedCount++;
    } catch (error) {
      state.status = 'error';
      state.error = error as Error;
      state.endTime = Date.now();
      this.errorCount++;

      logger.error(`延迟模块加载失败: ${moduleId}`, error as Error);
    } finally {
      profilePhaseEnd(tracePhase);
    }
  }
}

/** 全局延迟加载调度器实例 */
export const deferredLoader = new DeferredLoader();
