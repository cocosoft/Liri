/**
 * ModelRouter 初始化/解析基类（P3-3 #1824/#1826 自 modelRouter.ts 抽出）
 */
import { handleError } from '@openliri/infra/error/handleError';
import { UUID_RE } from '@openliri/kernel';
import { ModelRegistry } from './models/ModelRegistry.js';
import type { AppModelConfigService } from './models/AppModelConfigService';
import {
  dependencyRegistry,
  DepChange,
} from '@openliri/kernel/DependencyRegistry.js';
import type { TaskType } from '@openliri/infra/utils/aiContract';
import { type PdcaIntent as PdcaPhase } from '@modules/tasks/phases';
import {
  shouldLogRoutingDecisionAtInfo,
  DEFAULT_PHASE_TASK_MAP,
  PHASE_KEYS,
  detectPhase,
  ALL_TASK_TYPES,
  TASK_DEFINITIONS,
  enforceToolCapabilityGate,
  DEFAULT_TASK_CAPABILITY,
  TOOL_REQUIRED_TASK_TYPES,
  refreshTaskCapabilityMapping,
  getTaskCapabilities,
  isCapabilityTask,
  routingLogThrottle,
} from './modelRouterSupport';
import type {
  PhaseContext,
  TaskModelConfig,
  TaskDefinition,
  ModelRouterOptions,
} from './modelRouterSupport';
import { getLogger } from '@openliri/infra/monitoring';
import {
  cleanupModelTaskRefs,
  onModelRefsCleaned,
} from './models/modelConfigRefs.js';

const logger = getLogger('ai:model-router');

export abstract class ModelRouterBase {
  protected defaultModel: string;

  /** UUID → 模型名 缓存（启动时预加载） */
  protected uuidToModelName: Map<string, string> = new Map();

  /** 任务类型 → 模型 ID（DB 内存缓存，resolve() 同步读取） */
  protected _taskCache: Map<string, string> = new Map();

  /** #556：任务类型 → 备用模型 ID（ai_app_model_configs.fallback_model） */
  protected _fallbackCache: Map<string, string> = new Map();

  /** 当前模型 ID（DB 内存缓存） */
  protected _currentModel: string = '';

  /** DB 是否已加载 */
  protected _dbReady = false;
  /** #2804：DB 初始化进行中的共享 Promise（并发 resolveAsync 只初始化一次） */
  protected _dbInitPromise: Promise<void> | null = null;

  /** 缓存自引导 Promise，避免重复触发 */
  protected _autoDiscoverPromise: Promise<void> | null = null;

  /** 缓存旧配置迁移 Promise，避免重复触发 */
  protected _legacyMigrationPromise: Promise<void> | null = null;

  /** S3: 用户自定义阶段→模型直配映射（值为模型 UUID 或模型名；空则回退 DEFAULT_PHASE_TASK_MAP） */
  protected _phaseMapping: Partial<Record<PdcaPhase, string>> = {};

  /** C1：已告警过的「任务:模型」组合（每进程只告警一次，避免长会话刷屏） */
  protected _toolCapabilityWarned = new Set<string>();

  protected abstract notifyAllTaskChanges(): void;
  protected abstract triggerAutoDiscover(): void;
  protected abstract triggerLegacyMigration(): void;
  protected abstract readTasks(): TaskModelConfig;
  protected abstract readCurrentModel(): string;
  protected abstract resolveAsyncCore(taskType: TaskType): Promise<string>;

  protected constructor(options?: ModelRouterOptions) {
    this.defaultModel = options?.defaultModel || '';
    onModelRefsCleaned((modelId, purged) => {
      this.applyPurgedTaskRefs(modelId, purged);
    });
  }

  // ============================================================
  // UUID 辅助方法
  // ============================================================

  /** 检测字符串是否为 UUID 格式 */

  protected isUUID(value: string): boolean {
    return UUID_RE.test(value);
  }

  /** 预加载 UUID→模型名 缓存（从 DB 全量加载） */
  private async preloadUuidCache(): Promise<void> {
    try {
      const { modelPricingService } =
        await import('./models/ModelPricingService');
      await modelPricingService.initialize();
      const allModels = await modelPricingService.getAllPricing();
      this.uuidToModelName.clear();
      allModels.forEach((m) => {
        if (m.id) this.uuidToModelName.set(m.id, m.modelId);
      });
      logger.debug(
        `ModelRouter: 已预加载 ${this.uuidToModelName.size} 条 UUID→模型名映射`
      );
    } catch (err) {
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'preloadUuidCache',
      });
      logger.warning('ModelRouter: UUID 缓存预加载失败', {
        error: (err as Error).message,
      });
    }
  }

  /** 失效并重新预加载 UUID 缓存（模型增删后调用） */
  async invalidateUuidCache(): Promise<void> {
    await this.preloadUuidCache();
    logger.debug('ModelRouter: UUID 缓存已刷新');
  }

  // ============================================================
  // DB 初始化 + 内存缓存
  // ============================================================

  /**
   * 从 DB 加载任务分工到内存缓存（启动时调用一次）
   *
   * 加载顺序：
   * 1. 从 DB ai_app_model_configs 读取所有任务配置
   * 2. 若 DB 为空，尝试从 config.json 迁移（一次性）
   * 3. 填充 _taskCache 和 _currentModel
   *
   * 必须在使用 resolve() 之前调用。
   */
  async initFromDb(): Promise<void> {
    if (this._dbReady) return;
    if (this._dbInitPromise) return this._dbInitPromise;
    this._dbInitPromise = this.initFromDbInternal().finally(() => {
      this._dbInitPromise = null;
    });
    return this._dbInitPromise;
  }

  private async initFromDbInternal(): Promise<void> {
    try {
      const { appModelConfigService } =
        await import('./models/AppModelConfigService.js');
      await appModelConfigService.initialize();

      // 2026-11-09（真机实证：每次启动的 resolve 都报 UUID 缓存未命中）：**先**预加载
      // UUID→模型名，**再**发布任务缓存 —— 该顺序已下沉到 `_loadTaskCacheFromDb()`，
      // 使 `refreshTaskCache()` 等其它发布路径一并受益（详见该方法内注释）。
      await this._loadTaskCacheFromDb(appModelConfigService);

      // S3: 加载阶段→模型直配映射（持久化在 ai_app_model_configs，app_type = phase_<phase>）
      await this._loadPhaseMappingFromDb(appModelConfigService);

      if (this._taskCache.size === 0) {
        await this._migrateFromConfigJson(appModelConfigService);
      }

      // 刷新任务-能力映射（从 CapabilityService）
      await refreshTaskCapabilityMapping();

      this.triggerAutoDiscover();
      // 一次性迁移旧任务配置（模型名 → UUID），不阻塞启动
      this.triggerLegacyMigration();

      this._dbReady = true;
      logger.info('ModelRouter: DB 初始化完成', {
        taskCount: this._taskCache.size,
        currentModel: this._currentModel || '(未设置)',
      });
    } catch (err) {
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'initFromDb',
      });
      this._dbReady = true;
    }
  }

  /**
   * 从 DB 重新加载任务缓存（模型删除 / 外部变更后调用）
   */
  async refreshTaskCache(): Promise<void> {
    try {
      const { appModelConfigService } =
        await import('./models/AppModelConfigService.js');
      await appModelConfigService.initialize();
      await this._loadTaskCacheFromDb(appModelConfigService);

      // T2.2: 全量刷新后发布任务模型变更通知
      this.notifyAllTaskChanges();
      logger.debug('ModelRouter: 任务缓存已刷新');
    } catch (err) {
      void handleError(err, {
        module: 'ai:model-router',
        action: 'refreshTaskCache',
      });
    }
  }

  /**
   * 清理指定模型的任务分工引用（模型被删除 / 所属供应商被删除后调用）
   *
   * 清理范围：`ALL_TASK_TYPES`（含 `default`）+ `current` + `phase_*` 直配。
   * 实现下沉到 [`purgeModelRefs`](./models/modelConfigRefs.ts)（单一实现，两条删除路径共用）。
   *
   * @returns **实际被清理**的 app_type（既有调用方忽略返回值 ⇒ 兼容）
   */
  async cleanupTaskRef(modelId: string): Promise<string[]> {
    try {
      return await cleanupModelTaskRefs(modelId);
    } catch (err) {
      void handleError(err, {
        module: 'ai:model-router',
        action: 'cleanupTaskRef',
        context: { modelId },
      });
      return [];
    }
  }

  /** 应用 DB 清理结果到路由内存缓存（cleanupTaskRef 与供应商删除共用） */
  private applyPurgedTaskRefs(modelId: string, purged: string[]): void {
    for (const appType of purged) {
      if (appType === 'current') {
        this._currentModel = '';
        // T2.2: current 模型删除 → default 依赖 withdraw（若 default 也引用该模型）
        dependencyRegistry.withdraw(`model:default`);
        logger.info('ModelRouter: 级联清理当前模型引用', { modelId });
        continue;
      }
      if (appType.startsWith('phase_')) {
        const phase = appType.slice('phase_'.length);
        delete (this._phaseMapping as Record<string, string>)[phase];
        logger.info('ModelRouter: 级联清理阶段引用', { phase, modelId });
        continue;
      }
      this._taskCache.delete(appType as TaskType);
      // T2.2: 模型删除 → 该任务依赖被 withdraw（订阅方按预停用处理）
      dependencyRegistry.withdraw(`model:${appType}`);
      logger.info('ModelRouter: 级联清理任务引用', {
        taskType: appType,
        modelId,
      });
    }
  }

  /** 从 DB 加载任务配置到内存缓存 */
  private async _loadTaskCacheFromDb(
    svc: AppModelConfigService
  ): Promise<void> {
    // 2026-11-09（真机实证）：**任何**发布 `_taskCache` 的路径都必须先刷新 UUID→模型名映射，
    // 否则 `resolve()` 在两次 await 之间读到 UUID 而映射表为空 ⇒ 返回 ''（路由静默退化 +
    // 每次调用刷一条 `UUID缓存未命中` warning）。此前只在 `initFromDb` 前置了预加载，
    // `refreshTaskCache()`（TopologyWatcher / 启动期 API 触发的另一条发布路径）仍会制造同一窗口。
    await this.preloadUuidCache();

    this._taskCache.clear();
    this._fallbackCache.clear();

    for (const taskType of ALL_TASK_TYPES) {
      const config = await svc.getConfig(taskType);
      if (config?.model) {
        this._taskCache.set(taskType, config.model);
      }
      if (config?.fallbackModel) {
        this._fallbackCache.set(taskType, config.fallbackModel);
      }
    }

    const currentConfig = await svc.getConfig('current');
    if (currentConfig?.model) {
      this._currentModel = currentConfig.model;
    }
  }

  /** 从 DB 加载阶段→模型直配映射（app_type = phase_<phase>） */
  private async _loadPhaseMappingFromDb(
    svc: AppModelConfigService
  ): Promise<void> {
    this._phaseMapping = {};
    for (const phase of PHASE_KEYS) {
      const config = await svc.getConfig(`phase_${phase}`);
      if (config?.model) {
        this._phaseMapping[phase] = config.model;
      }
    }
  }

  /**
   * 从 config.json 迁移到 DB（一次性）
   */
  private async _migrateFromConfigJson(
    svc: AppModelConfigService
  ): Promise<void> {
    try {
      const { configManager } = await import('@openliri/infra/config');

      const models = configManager.getConfigValue<{
        current?: string;
        tasks?: Record<string, string>;
      }>('models');

      if (!models) return;

      let migrated = 0;

      if (models.tasks && Object.keys(models.tasks).length > 0) {
        for (const [taskType, modelId] of Object.entries(models.tasks)) {
          if (modelId) {
            await svc.setConfig(taskType, { model: modelId });
            this._taskCache.set(taskType, modelId);
            migrated++;
          }
        }
      }

      if (models.current) {
        await svc.setConfig('current', { model: models.current });
        this._currentModel = models.current;
        migrated++;
      }

      if (migrated > 0) {
        logger.info('ModelRouter: 已从 config.json 迁移到 DB', {
          taskCount: Object.keys(models.tasks || {}).length,
          hasCurrent: !!models.current,
        });
      }
    } catch (err) {
      void handleError(err, {
        module: 'ai:model-router',
        action: 'migrateFromConfigJson',
      });
    }
  }

  // ============================================================
  // 公共 API — 模型解析
  // ============================================================

  /**
   * 根据任务类型解析模型名
   * 优先级：显式任务配置 > default 兜底 > 当前模型（旧格式） > 硬编码默认
   * UUID 解析：三级兜底（缓存 → 预加载重试 → 空字符串）
   *   返回空字符串（非 UUID 原文）防止下游 getByModel(UUID) 匹配失败
   *
   * 性能埋点：同步高频方法，仅当单次耗时 > 5ms 时输出 warning（正常微秒级路径零额外日志）
   */
  resolve(taskType: TaskType): string {
    const t0 = performance.now();
    // T-②04（2026-10-02）：把**决策来源**一并带出，供统一出口落一条 **INFO** 决策日志
    //（原只有各分支的 `debug` ⇒ 默认不落盘，"路由命中/回退"不可观测）
    const decision: { source: string } = { source: 'configured' };
    const result = this.resolveInner(taskType, decision);
    // P2-1：按 `taskType:source` 每秒最多一条（重复调用只累计，下一条带 suppressed）
    const throttle = routingLogThrottle.tick(`${taskType}:${decision.source}`);
    if (throttle.emit) {
      const routingMeta = {
        task: taskType,
        model: result || '(空)',
        source: decision.source,
        ...(throttle.suppressed > 0 ? { suppressed: throttle.suppressed } : {}),
      };
      // P2-1（2026-11-04）：稳态命中降 debug，回退/空结果保留 INFO（判据见
      // `shouldLogRoutingDecisionAtInfo`；真机 88 323/88 328 条都是 `configured`）。
      if (
        shouldLogRoutingDecisionAtInfo({
          source: decision.source,
          result,
        })
      ) {
        logger.info('ModelRouter.resolve: 路由决策', routingMeta);
      } else {
        logger.debug('ModelRouter.resolve: 路由决策', routingMeta);
      }
    }
    const elapsedMs = performance.now() - t0;
    if (elapsedMs > 5) {
      logger.warning(
        `ModelRouter.resolve: 性能埋点 单次耗时=${elapsedMs.toFixed(2)}ms task=${taskType} → ${result || '(空)'}（正常应 <1ms，检查是否频繁触发 UUID 预加载）`
      );
    }
    return result;
  }

  /**
   * P3 role 路由（2026-09-06，Teamwork）：按编排角色解析模型名。
   * 语义：读取任务分工配置中的 role 字段（generator/verifier）→ UUID 转模型名；
   * 未配置或 UUID 未命中 → 返回 ''（消费端回退现状路由，验收 #6 默认兼容）。
   */
  resolveRole(role: 'generator' | 'verifier'): string {
    const tasks = this.readTasks();
    const value = tasks[role];
    if (!value) return '';
    if (this.isUUID(value)) {
      const modelName = this.uuidToModelName.get(value);
      if (modelName) return modelName;
      // UUID 缓存未命中 → 触发异步预加载（同 resolve() 语义）
      void this.preloadUuidCache();
      logger.warning(
        `ModelRouter.resolveRole: UUID缓存未命中 role=${role} uuid=${value} → 本次返回空`
      );
      return '';
    }
    return value;
  }

  /**
   * resolve() 内部实现（独立方法以便统一出口计时）。
   *
   * T-②04（2026-10-02）：经 `decision.source` **回报决策来源**（在**分支入口**打标，单点，
   * 不逐 `return` 重复）；取值 `configured` / `capability-unconfigured` / `fallback-default`
   * / `fallback-current` / `hardcoded-default`。日志仅一条（由 `resolve()` 出口落 INFO）。
   */
  private resolveInner(
    taskType: TaskType,
    decision?: { source: string }
  ): string {
    const tasks = this.readTasks();
    const configured = tasks[taskType];
    logger.debug(
      `ModelRouter.resolve: 入口 task=${taskType} 配置=${configured || '(无)'} 标识=${configured && this.isUUID(configured) ? 'UUID' : '模型名'}`
    );

    if (tasks[taskType]) {
      if (decision) decision.source = 'configured';
      const value = tasks[taskType]!;
      if (this.isUUID(value)) {
        const modelName = this.uuidToModelName.get(value);
        if (modelName) {
          logger.debug(
            `ModelRouter.resolve: UUID缓存命中 task=${taskType} uuid=${value} → model=${modelName}`
          );
          return modelName;
        }
        // 缓存未命中 → 触发异步预加载（下次调用可用），当前次返回空
        void this.preloadUuidCache();
        logger.warning(
          `ModelRouter.resolve: UUID缓存未命中 task=${taskType} uuid=${value} → 已触发异步预加载，本次返回空（resolveAsync 将走 DB 兜底）`
        );
        return '';
      }
      logger.debug(
        `ModelRouter.resolve: 直接模型名 task=${taskType} → model=${value}`
      );
      return value;
    }

    // 能力路由（视频/图片/嵌入等）不 fallback 到对话模型
    // 对话模型如 deepseek-chat 不具备生图/生视频能力，fallback 会导致调用失败
    if (isCapabilityTask(taskType)) {
      if (decision) decision.source = 'capability-unconfigured';
      logger.debug(
        `ModelRouter.resolve: 能力路由 ${taskType} 未配置且不 fallback 到对话模型`
      );
      return '';
    }

    if (taskType !== 'default' && tasks.default) {
      if (decision) decision.source = 'fallback-default';
      const defaultVal = tasks.default;
      if (this.isUUID(defaultVal)) {
        const modelName = this.uuidToModelName.get(defaultVal);
        if (modelName) {
          logger.debug(
            `ModelRouter.resolve: 回退default UUID缓存命中 task=${taskType} uuid=${defaultVal} → model=${modelName}`
          );
          return modelName;
        }
        void this.preloadUuidCache();
        logger.warning(
          `ModelRouter.resolve: 回退default UUID缓存未命中 task=${taskType} uuid=${defaultVal} → 已触发异步预加载，本次返回空`
        );
        return '';
      }
      logger.debug(
        `ModelRouter.resolve: 回退default模型名 task=${taskType} → model=${defaultVal}`
      );
      return defaultVal;
    }

    const current = this.readCurrentModel();
    if (current) {
      if (decision) decision.source = 'fallback-current';
      // 与 tasks.default 同规则：config.current 可能存 UUID（setCurrentModel 写入），须转模型名
      if (this.isUUID(current)) {
        const modelName = this.uuidToModelName.get(current);
        if (modelName) {
          logger.debug(
            `ModelRouter.resolve: 回退current UUID缓存命中 task=${taskType} uuid=${current} → model=${modelName}`
          );
          return modelName;
        }
        void this.preloadUuidCache();
        logger.warning(
          `ModelRouter.resolve: 回退current UUID缓存未命中 task=${taskType} uuid=${current} → 已触发异步预加载，本次返回空`
        );
        return '';
      }
      logger.debug(
        `ModelRouter.resolve: 回退current模型名 task=${taskType} → model=${current}`
      );
      return current;
    }

    if (decision) decision.source = 'hardcoded-default';
    logger.debug(
      `ModelRouter: 任务 ${taskType} 使用硬编码默认 → ${this.defaultModel || '(空)'}`
    );
    return this.defaultModel;
  }

  /**
   * S3: 阶段感知解析 — 根据 PDCA 阶段选择模型
   * 优先使用阶段直配模型（模型管理 → 任务分工 → 阶段偏好），
   * 未配置时回退到阶段默认任务类型；置信度 < 0.7 降级为原始 taskType
   */
  resolveWithPhase(taskType: TaskType, phaseContext?: PhaseContext): string {
    // 无阶段上下文或无置信度 → 用原始 taskType
    if (
      !phaseContext ||
      (phaseContext.confidence != null && phaseContext.confidence < 0.7)
    ) {
      return this.resolve(taskType);
    }

    // 阶段直配模型（值可能是模型 UUID 或模型名）
    const phaseModel = this._phaseMapping[phaseContext.phase];
    if (phaseModel) {
      // 兼容旧配置：值若是任务类型（如 'coding'），按任务解析
      if ((ALL_TASK_TYPES as readonly string[]).includes(phaseModel)) {
        const legacy = this.resolve(phaseModel as TaskType);
        if (legacy) {
          logger.debug(
            `ModelRouter: 阶段 ${phaseContext.phase} → 旧任务类型 ${phaseModel} → ${legacy}`
          );
          return legacy;
        }
      } else {
        // 模型直配：UUID → 模型名，或直接是模型名
        // 与 resolve() 一致：UUID 缓存 miss 时返回空（触发预加载），
        // 禁止把 UUID 原文泄漏到运行时（下游 getByModel(UUID) 会匹配失败）
        let resolved: string | undefined;
        if (this.isUUID(phaseModel)) {
          resolved = this.uuidToModelName.get(phaseModel);
          if (!resolved) {
            void this.preloadUuidCache();
            logger.warning(
              `ModelRouter: 阶段直配 UUID ${phaseModel} 缓存未命中，已触发预加载，本次返回空`
            );
          }
        } else {
          resolved = phaseModel;
        }
        if (resolved) {
          logger.debug(
            `ModelRouter: 阶段直配模型 ${phaseContext.phase}(${phaseContext.confidence}) → ${resolved}`
          );
          return resolved;
        }
      }
    }

    // 回退：阶段 → 默认任务类型 → 任务模型
    const phaseTaskType = DEFAULT_PHASE_TASK_MAP[phaseContext.phase];
    const result = this.resolve(phaseTaskType);

    // 如果阶段映射的 taskType 未配置模型，回退到原始 taskType
    if (!result) {
      logger.debug(
        `ModelRouter: 阶段 ${phaseContext.phase} → ${phaseTaskType} 未配置，回退 ${taskType}`
      );
      return this.resolve(taskType);
    }

    logger.debug(
      `ModelRouter: 阶段路由 ${phaseContext.phase}(${phaseContext.confidence}) → ${phaseTaskType} → ${result}`
    );
    return result;
  }

  /**
   * 异步解析模型名（带 UUID 缓存 miss 时的 DB 兜底）
   *
   * 与 resolve() 的区别：UUID 缓存未命中时，resolve() 返回空字符串并异步预加载；
   * resolveAsync() 则同步查 DB 并填充缓存，确保当前请求不返回空。
   * 适合作为 resolveModelRoute() 等关键路径的入口。
   *
   * C1（2026-11-04）→ **P0-3（2026-11-05）硬拦截**：解析出口统一做一次工具能力校验
   * （`assertToolCapability`）。chat / 长程 / 子代理共用本入口 ⇒ 单点覆盖。
   */
  async resolveAsync(taskType: TaskType): Promise<string> {
    // #2804：启动早期消费者（EmbeddingManager/知识库）可能早于显式 initFromDb 调用；
    // 异步路由必须自洽地先加载 DB 任务配置，避免返回空触发静默降级。
    if (!this._dbReady) await this.initFromDb();
    const modelId = await this.resolveAsyncCore(taskType);
    this.assertToolCapability(taskType, modelId);
    return modelId;
  }

  /**
   * C1（2026-11-04）告警版 → **P0-3（2026-11-05）硬拦截**：
   * 判据抽到 `enforceToolCapabilityGate`（纯函数、可单测），本方法只负责取能力并
   * 在**每进程首次**记录一条 warning（便于日志里定位是谁配错了），随后**抛出**可读错误。
   *
   * 观察期证据：日志中**零条**真实「未声明工具能力」告警（唯一命中是工具结果里的
   * 文档检索文本），且 `agent` 任务已切到云端工具模型 ⇒ 误伤面仅为"显式配错"的配置。
   */
  private assertToolCapability(taskType: TaskType, modelId: string): void {
    const capabilities = modelId
      ? ModelRegistry.getInstance().getModel(modelId)?.capabilities
      : undefined;
    try {
      enforceToolCapabilityGate(taskType, modelId, capabilities);
    } catch (err) {
      const dedupKey = `${taskType}:${modelId}`;
      if (!this._toolCapabilityWarned.has(dedupKey)) {
        this._toolCapabilityWarned.add(dedupKey);
        logger.warning('ModelRouter: 派发前拦截（工具能力不匹配）', {
          task: taskType,
          model: modelId,
          capabilities,
        });
      }
      throw err;
    }
  }
}
