// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * ModelRouter — 统一模型路由层
 *
 * 职责：作为全系统获取模型名的唯一入口，根据任务类型解析出具体模型 ID。
 *       运行时按任务类型（TaskType）从 ConfigManager 静态路由。
 *       不参与管理 API 的应用级模型配置（由 AppModelConfigService 负责）。
 * 配置源：ConfigManager（持久化到 config.json），向前兼容 process.env 读取。
 *
 * 设计原则：
 * - 调用方只需告知任务类型，无需关心模型名来源
 * - 为未来智能路由（SmartRouter）预留扩展点：本类的 resolve() 可被子类覆盖
 * - 保持无状态（所有状态来自 ConfigManager），可安全用于各处
 *
 * 与 SmartRouter 的关系：
 *   SmartRouter 持有 ModelRouter 实例作为兜底（fallbackToModelRouter），
 *   当智能路由开关关闭或无配置时回退到此静态路由。
 *
 * 与 AppModelConfigService 的关系：
 *   AppModelConfigService 按应用类型（AppModelTarget）从 SQLite 路由，
 *   仅由 ModelManagementAPI 使用，不参与运行时 chat 请求。
 */
import { handleError } from '@openliri/infra/error/handleError';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { ModelRegistry } from './models/ModelRegistry.js';
import type { APIProvider } from './models/ModelConfigs.js';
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
import { ModelRouterBase } from './modelRouterBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('ai:model-router');

export {
  shouldLogRoutingDecisionAtInfo,
  DEFAULT_PHASE_TASK_MAP,
  PHASE_KEYS,
  detectPhase,
  ALL_TASK_TYPES,
  TASK_DEFINITIONS,
  enforceToolCapabilityGate,
} from './modelRouterSupport';
export type {
  TaskType,
  PdcaPhase,
  PhaseContext,
  TaskModelConfig,
  TaskDefinition,
  ModelRouterOptions,
} from './modelRouterSupport';

export class ModelRouter extends ModelRouterBase {
  private static instance: ModelRouter;
  /** issue #2611：同一 taskType 解析失败仅 warn 一次，避免每次调用刷日志 */
  private warnedResolveFailureTasks = new Set<TaskType>();

  static getInstance(options?: ModelRouterOptions): ModelRouter {
    if (!ModelRouter.instance) {
      ModelRouter.instance = new ModelRouter(options);
    }
    return ModelRouter.instance;
  }

  private constructor(options?: ModelRouterOptions) {
    super(options);
  }

  protected async resolveAsyncCore(taskType: TaskType): Promise<string> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('modelRouter.resolveAsync', {
      'task.type': taskType,
    });
    try {
      const result = this.resolve(taskType);
      if (result) {
        const fallback = await this.tryResolveFallbackForUnavailablePrimary(
          taskType,
          result
        );
        if (fallback) {
          this.warnedResolveFailureTasks.delete(taskType);
          otel.endSpanSafe(span, SpanStatusCode.OK);
          return fallback;
        }
        this.warnedResolveFailureTasks.delete(taskType);
        logger.debug(
          `ModelRouter.resolveAsync: resolve() 直接命中 task=${taskType} → model=${result}（未走 DB 兜底）`
        );
        otel.endSpanSafe(span, SpanStatusCode.OK);
        return result;
      }

      // resolve() 返回空 → 可能是 UUID 缓存 miss → 查 DB 兜底
      const tasks = this.readTasks();
      const value = tasks[taskType] || tasks.default;
      logger.debug(
        `ModelRouter.resolveAsync: resolve() 返回空，进入 DB 兜底 task=${taskType} 待解析=${value || '(无)'} 标识=${value && this.isUUID(value) ? 'UUID' : '模型名/空'}`
      );
      if (value && this.isUUID(value)) {
        try {
          const { modelPricingService } =
            await import('./models/ModelPricingService');
          await modelPricingService.initialize();
          const record = await modelPricingService.getPricingById(value);
          if (record?.modelId) {
            this.uuidToModelName.set(value, record.modelId);
            logger.info(
              `ModelRouter.resolveAsync: UUID DB兜底命中 task=${taskType} uuid=${value} → model=${record.modelId}（缓存已填充，后续 resolve 直接命中）`
            );
            otel.endSpanSafe(span, SpanStatusCode.OK);
            return record.modelId;
          }
          logger.warning('ModelRouter.resolveAsync: UUID DB兜底查无此记录', {
            uuid: value,
            taskType,
          });
        } catch (err) {
          await handleError(err, {
            module: 'ai:model-router',
            action: 'resolveAsync:dbLookup',
            context: { uuid: value, taskType },
          });
        }
      }

      // DB 兜底也失败，回退到 current/default
      const current = this.readCurrentModel();
      if (current && this.isUUID(current)) {
        try {
          const { modelPricingService } =
            await import('./models/ModelPricingService');
          const record = await modelPricingService.getPricingById(current);
          if (record?.modelId) {
            this.uuidToModelName.set(current, record.modelId);
            logger.info(
              `ModelRouter.resolveAsync: current UUID DB兜底命中 task=${taskType} uuid=${current} → model=${record.modelId}（缓存已填充）`
            );
            otel.endSpanSafe(span, SpanStatusCode.OK);
            return record.modelId;
          }
          logger.warning(
            'ModelRouter.resolveAsync: current UUID DB兜底查无此记录',
            {
              uuid: current,
              taskType,
            }
          );
        } catch (err) {
          await handleError(err, {
            module: 'ai:model-router',
            action: 'resolveAsync:currentFallback',
            context: { uuid: current, taskType },
          });
        }
      }

      const finalResult = current || this.defaultModel;
      if (!this.warnedResolveFailureTasks.has(taskType)) {
        this.warnedResolveFailureTasks.add(taskType);
        logger.warning(
          `ModelRouter.resolveAsync: 所有路径均未解析到有效模型，返回兜底=${finalResult || '(空)'}`,
          {
            taskType,
            current,
            defaultModel: this.defaultModel,
          }
        );
      }
      otel.endSpanSafe(span, SpanStatusCode.ERROR, 'all paths exhausted');
      return finalResult;
    } catch (err) {
      otel.recordError(
        span,
        err instanceof Error ? err : new Error(String(err))
      );
      otel.endSpanSafe(span, SpanStatusCode.ERROR, String(err));
      // §1.9: catch 统一走 handleError；随后重新抛出，保持调用方（resolveModelRoute 等）可感知
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'resolveAsync',
      });
      throw err;
    }
  }

  /**
   * 根据任务类型解析模型名，并映射为指定提供商的 API 模型名
   */
  resolveMapped(taskType: TaskType, providerId: string): string {
    const modelKey = this.resolve(taskType);
    if (!modelKey || !providerId) return modelKey;

    try {
      const registry = ModelRegistry.getInstance();
      const mapped = registry.getModelNameForProvider(
        modelKey,
        providerId as APIProvider
      );
      if (mapped) {
        logger.debug(
          `ModelRouter: ${modelKey} → ${mapped} (provider: ${providerId})`
        );
        return mapped;
      }
    } catch (err) {
      handleError(err, { module: 'ai:modelRouter', action: 'resolveMapped' });
      logger.warning('ModelRouter: resolveMapped 失败，回退到原始模型名', {
        error: (err as Error).message,
      });
    }
    return modelKey;
  }

  /**
   * 获取当前选中的模型 ID
   */
  getCurrentModel(): string {
    return this.readCurrentModel();
  }

  /**
   * 设置当前模型 ID（持久化到 DB ai_app_model_configs 的 current + default）
   *
   * @param modelId - 模型 UUID
   * @param modelName - 可选模型名，传入时同步更新 uuidToModelName 缓存，
   *                    确保 resolve() 的 UUID→名称转换能命中
   */
  async setCurrentModel(modelId: string, modelName?: string): Promise<void> {
    try {
      const { appModelConfigService } =
        await import('./models/AppModelConfigService.js');
      await appModelConfigService.initialize();

      await appModelConfigService.setConfig('current', { model: modelId });
      this._currentModel = modelId;

      // 保存旧 default（用于后续判断 chat 任务是否"从 default 继承"），
      // 必须在 setConfig('default') 之前读取，否则拿到的是新值。
      const previousDefault = this._taskCache.get('default');

      await appModelConfigService.setConfig('default', { model: modelId });
      this._taskCache.set('default', modelId);

      // 同步更新 UUID→模型名 缓存，避免 resolve() 查 UUID 时返回空
      if (modelName && this.isUUID(modelId)) {
        this.uuidToModelName.set(modelId, modelName);
      }

      // 仅清除与被替换模型相同的聊天任务（从 default 继承来的），
      // 保留用户显式配置的任务分工（如 chat→GPT-4, default→DeepSeek 时切换不改 chat）
      const chatOverrides = [
        'chat',
        'coding',
        'quick',
        'agent',
        'scheduled',
        'local',
        'translation',
        'knowledge_compile',
      ];
      let preservedCount = 0;
      let clearedCount = 0;
      for (const t of chatOverrides) {
        const current = this._taskCache.get(t);
        // 仅当任务无显式配置，或配置值等于旧 default（即从 default 继承的）时才清除
        if (!current || current === previousDefault) {
          this._taskCache.delete(t);
          await appModelConfigService.deleteConfig(t).catch(() => {
            /* 条目不存在则跳过 */
          });
          clearedCount++;
        } else {
          preservedCount++;
        }
      }

      logger.info(
        `ModelRouter: 当前模型已设置为 ${modelId}` +
          (modelName ? ` (${modelName})` : '') +
          ` | 清除继承任务: ${clearedCount} | 保留显式任务: ${preservedCount}`
      );

      // T2.2: 发布 default/current 变更（chat 类任务继承 default 的已清除，一并通知）
      this.notifyTaskChange('default');
      for (const t of chatOverrides) {
        this.notifyTaskChange(t as TaskType);
      }
    } catch (err) {
      await handleError(err, {
        module: 'ai:model-router',
        action: 'setCurrentModel',
        context: { modelId, modelName },
      });
      throw err;
    }
  }

  /**
   * 获取所有任务分工配置（从内存缓存读取）
   */
  getTasks(): TaskModelConfig {
    const tasks: Record<string, string> = {};
    for (const [k, v] of this._taskCache) {
      tasks[k] = v;
    }
    return tasks as TaskModelConfig;
  }

  /** #556：获取任务 → 备用模型映射 */
  getFallbacks(): Record<string, string> {
    const fallbacks: Record<string, string> = {};
    for (const [k, v] of this._fallbackCache) {
      fallbacks[k] = v;
    }
    return fallbacks;
  }

  /** #556：解析备用模型为模型名（UUID 优先查 DB 并填充缓存） */
  private async resolveFallbackModel(
    taskType: TaskType
  ): Promise<string | undefined> {
    const raw = this._fallbackCache.get(taskType);
    if (!raw) return undefined;
    try {
      if (this.isUUID(raw)) {
        if (this.uuidToModelName.has(raw)) {
          return this.uuidToModelName.get(raw);
        }
        const { modelPricingService } =
          await import('./models/ModelPricingService');
        await modelPricingService.initialize();
        const record = await modelPricingService.getPricingById(raw);
        if (record?.modelId) {
          this.uuidToModelName.set(raw, record.modelId);
          return record.modelId;
        }
        return undefined;
      }
      return raw;
    } catch {
      return this.isUUID(raw) ? undefined : raw;
    }
  }

  /** #556：主目标不可用（模型不存在/禁用/供应商停用）时返回备用模型名 */
  private async tryResolveFallbackForUnavailablePrimary(
    taskType: TaskType,
    primaryModel: string
  ): Promise<string | undefined> {
    const rawFallback = this._fallbackCache.get(taskType);
    if (!rawFallback) return undefined;
    try {
      const { modelPricingService } =
        await import('./models/ModelPricingService');
      await modelPricingService.initialize();
      const primaryRecord =
        (await modelPricingService.getPricingById(primaryModel)) ??
        (await modelPricingService.getPricing(primaryModel));
      let primaryAvailable = Boolean(primaryRecord && primaryRecord.enabled);
      if (primaryAvailable && primaryRecord?.providerId) {
        const { getProviderManager } =
          await import('./providers/ProviderManager.js');
        const providers = await getProviderManager().listProviders();
        const provider =
          providers.find(
            (p: { id?: string }) => p.id === primaryRecord.providerId
          ) ??
          providers.find(
            (p: { providerType?: string }) =>
              p.providerType === primaryRecord.providerId
          );
        primaryAvailable = Boolean(provider && provider.isActive);
      }
      if (primaryAvailable) return undefined;
      const fallbackModel = await this.resolveFallbackModel(taskType);
      if (!fallbackModel) return undefined;
      logger.warn('ModelRouter: 主模型不可用，降级到备用模型', {
        taskType,
        primaryModel,
        fallbackModel,
      });
      return fallbackModel;
    } catch {
      return undefined;
    }
  }

  /**
   * T2.2: 订阅指定任务的模型变更（模型热切换通知）。
   * 通知 payload：{ type, prev, next, at }（next 为新模型 ID，withdraw 时为 undefined）。
   * 订阅契约（重激活协议）：
   *   a) 无在途请求 → 立即采用新模型；
   *   b) 有在途请求且可取消 → 默认允许完成当前请求，下一次请求采用新模型（保守）；
   *   c) 在途请求不可取消 → 本次继续，下次采用。
   * 返回 unsub 函数。
   */
  subscribeTask(
    taskType: TaskType,
    cb: (change: DepChange) => void
  ): () => void {
    return dependencyRegistry.subscribe(`model:${taskType}`, cb);
  }

  /** T2.2: 读取任务当前模型（未就绪返回 undefined，等待而非报错） */
  injectTask(taskType: TaskType): string | undefined {
    return dependencyRegistry.inject<string>(`model:${taskType}`);
  }

  /**
   * T2.2: 发布单任务模型变更通知。
   * 仅当模型值变化（Object.is）时通知订阅者；依赖注册表未提供时跳过。
   */
  private notifyTaskChange(taskType: TaskType): void {
    const modelId = this._taskCache.get(taskType);
    // 仅发布已配置的任务；未配置（undefined）不发布，避免 withdraw 语义混淆
    if (modelId) {
      dependencyRegistry.provide(`model:${taskType}`, modelId);
    }
  }

  /** T2.2: 发布所有任务模型变更通知（refreshTaskCache 全量刷新后调用） */
  protected notifyAllTaskChanges(): void {
    for (const taskType of ALL_TASK_TYPES) {
      this.notifyTaskChange(taskType);
    }
  }

  /**
   * 保存任务分工配置（持久化到 DB + 更新内存缓存）
   */
  async setTasks(
    tasks: TaskModelConfig,
    fallbacks?: Record<string, string | null | undefined>
  ): Promise<void> {
    const { appModelConfigService } =
      await import('./models/AppModelConfigService.js');
    await appModelConfigService.initialize();

    const entries = Object.entries(tasks) as [string, string][];

    for (const [taskType, modelId] of entries) {
      if (modelId) {
        // N-46（2026-09-20）：本方法**仅**由用户保存路径调用（`PUT /v1/models/tasks`
        // → `handleSaveTasks` → `setTasks`）⇒ 标记 `source='user'`，使该任务在
        // chat 类 route 上**优先于 SmartRouter 档位**（见 `resolveModelRoute` 的
        // "显式配置优先"分支）。系统播种/自动清理走默认 `'seed'`，不夺走路由决定权。
        await appModelConfigService.setConfig(taskType, {
          model: modelId,
          source: 'user',
        });
        this._taskCache.set(taskType, modelId);
      } else if (taskType !== 'default') {
        // Teamwork P3 收尾（2026-09-07，预存问题 K 补充 2-B）：空串 / null / undefined
        // 均视为清除该任务配置（前端清空下拉保存 → role/任务恢复"未设置/跟随默认"）；
        // default 空值跳过（deleteConfig 禁止删 default，保持静默）；body 缺失键不处理。
        await appModelConfigService.deleteConfig(taskType);
        this._taskCache.delete(taskType);
      }
    }

    if (fallbacks) {
      for (const [taskType, fallback] of Object.entries(fallbacks)) {
        const value = typeof fallback === 'string' ? fallback.trim() : '';
        if (value) {
          await appModelConfigService.setConfig(taskType, {
            fallbackModel: value,
            source: 'user',
          });
          this._fallbackCache.set(taskType, value);
        } else {
          await appModelConfigService.setConfig(taskType, {
            fallbackModel: '',
            source: 'user',
          });
          this._fallbackCache.delete(taskType);
        }
      }
    }

    // T2.2: 发布任务模型变更通知（模型热切换）
    for (const [taskType] of entries) {
      this.notifyTaskChange(taskType as TaskType);
    }

    logger.info('ModelRouter: 任务分工已保存', { taskCount: entries.length });
  }

  /**
   * S3: 获取阶段→模型自定义映射
   */
  getPhaseMapping(): Partial<Record<PdcaPhase, string>> {
    return { ...this._phaseMapping };
  }

  /**
   * S3: 保存阶段→模型自定义映射（持久化到 DB + 更新内存缓存）
   *
   * 与任务分工一致：每个阶段以 app_type = phase_<phase> 存到
   * ai_app_model_configs 表，后端重启后自动恢复（由 initFromDb 加载）。
   */
  async setPhaseMapping(
    mapping: Partial<Record<PdcaPhase, string>>
  ): Promise<void> {
    this._phaseMapping = { ...mapping };
    logger.info('ModelRouter: 阶段映射已保存', mapping);

    try {
      const { appModelConfigService } =
        await import('./models/AppModelConfigService.js');
      await appModelConfigService.initialize();

      for (const phase of PHASE_KEYS) {
        const model = mapping[phase];
        if (model) {
          await appModelConfigService.setConfig(`phase_${phase}`, { model });
        } else {
          await appModelConfigService.deleteConfig(`phase_${phase}`);
        }
      }
    } catch (err) {
      // 持久化失败不阻断内存更新（内存映射已生效，重启后可能丢失）
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'setPhaseMappingPersist',
      });
    }
  }

  // ============================================================
  // 内部读取（内存缓存）
  // ============================================================

  /** 任务配置（内存缓存读取） */
  protected readTasks(): TaskModelConfig {
    return this.getTasks();
  }

  /** 当前模型（内存缓存读取） */
  protected readCurrentModel(): string {
    if (this._currentModel) return this._currentModel;

    const defaultTask = this._taskCache.get('default');
    if (defaultTask) return defaultTask;

    return '';
  }

  /**
   * 异步触发启动自引导：从 model_registry 扫描模型能力，
   * 自动填充 taskType → modelId 映射并持久化到 DB
   */
  protected triggerAutoDiscover(): void {
    if (this._autoDiscoverPromise) return;
    this._autoDiscoverPromise = this.runAutoDiscover();
  }

  private async runAutoDiscover(): Promise<void> {
    try {
      const { modelPricingService } =
        await import('./models/ModelPricingService');
      await modelPricingService.initialize();
      const allModels = await modelPricingService.getAllPricing();

      if (!allModels || allModels.length === 0) {
        logger.info('ModelRouter: 自动发现跳过（无已注册模型）');
        return;
      }

      const tasks: Record<string, string> = {};

      // 为需要特定能力的任务找匹配模型
      for (const taskType of ALL_TASK_TYPES) {
        const requiredCaps = getTaskCapabilities(taskType);
        if (requiredCaps.length === 0) continue;

        // 找到具备所有必需能力的模型（AND 语义）
        const match = allModels.find((m) => {
          if (!m.enabled) return false;
          const modelCaps = m.capabilities || [];
          return requiredCaps.every((cap) => modelCaps.includes(cap));
        });

        if (match) {
          tasks[taskType] = match.id || match.modelId; // 优先 UUID，回退模型名
        }
      }

      // 为 chat 类任务找任意可用聊天模型
      const chatTasks: TaskType[] = [
        'default',
        'chat',
        'coding',
        'quick',
        'agent',
        'scheduled',
        'local',
        'translation',
        'knowledge_compile',
      ];
      // 非聊天能力标签（与 handleGetCurrentModel 保持一致）
      const nonChatCaps = new Set([
        'embedding',
        'image_generation',
        'video_generation',
        'text_to_video',
        'image_to_video',
        'text_to_speech',
        'speech_recognition',
        'reranking',
        'moderation',
        'image_editing',
      ]);
      const usedModels = new Set(Object.values(tasks));
      const chatModel = allModels.find((m) => {
        if (!m.enabled) return false;
        if (usedModels.has(m.id || m.modelId)) return false;
        // 排除只有非聊天能力的模型（如纯 embedding 模型）
        const caps = m.capabilities || [];
        if (caps.length > 0 && caps.every((c) => nonChatCaps.has(c)))
          return false;
        return true;
      });
      if (chatModel) {
        for (const t of chatTasks) {
          if (!tasks[t]) tasks[t] = chatModel.id || chatModel.modelId; // 优先 UUID
        }
      }

      if (Object.keys(tasks).length > 0) {
        // 合并而非覆盖：用户手动配置的任务优先保留，仅填充空位
        const existing = this.readTasks();
        const merged: Record<string, string> = { ...tasks };
        for (const [key, val] of Object.entries(existing)) {
          if (val) merged[key] = val;
        }
        await this.setTasks(merged as TaskModelConfig);
        logger.info('ModelRouter: 自动发现完成，已合并任务分工', {
          discovered: Object.keys(tasks),
          existing: Object.keys(existing).filter(
            (k) => (existing as Record<string, string | undefined>)[k]
          ),
        });
      } else {
        logger.info('ModelRouter: 自动发现完成（无匹配模型）');
      }
    } catch (err) {
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'runAutoDiscover',
      });
      logger.warn('ModelRouter: 自动发现异常', {
        error: (err as Error).message,
      });
    }
  }

  /** 触发旧配置迁移（仅首次调用） */
  protected triggerLegacyMigration(): void {
    if (this._legacyMigrationPromise) return;
    this._legacyMigrationPromise = this.migrateLegacyTaskConfig();
  }

  /**
   * 迁移旧任务配置：模型名 → UUID（批量查询，避免 N+1）
   * 写回失败不阻塞启动，仅记录日志供排查
   */
  private async migrateLegacyTaskConfig(): Promise<void> {
    try {
      const tasks = this.readTasks();
      if (Object.keys(tasks).length === 0) return;

      // 一次性加载所有模型映射
      const { modelPricingService } =
        await import('./models/ModelPricingService');
      await modelPricingService.initialize();
      const allModels = await modelPricingService.getAllPricing();
      const nameToUuid = new Map(
        allModels
          .filter((m) => m.id)
          .map((m) => [m.modelId, m.id] as [string, string])
      );

      let migrated = false;
      const newTasks: Record<string, string> = {};

      for (const [taskType, value] of Object.entries(tasks)) {
        if (this.isUUID(value)) {
          newTasks[taskType] = value;
        } else {
          const uuid = nameToUuid.get(value);
          if (uuid) {
            newTasks[taskType] = uuid;
            migrated = true;
          } else {
            newTasks[taskType] = value; // 保留原值
          }
        }
      }

      if (migrated) {
        await this.setTasks(newTasks as TaskModelConfig);
        logger.info('ModelRouter: 已完成旧任务配置的 UUID 迁移');
      }
    } catch (err) {
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'migrateLegacyTaskConfig',
      });
      logger.warning('ModelRouter: 旧任务配置 UUID 迁移失败，下次启动重试', {
        error: (err as Error).message,
      });
    }
  }

  /**
   * 检查任务模型的可用性
   * @returns 每个任务对应的模型是否可用
   */
  getTaskAvailability(): Record<
    TaskType,
    { modelId: string; available: boolean; missingCapability?: string }
  > {
    const tasks = this.readTasks();
    const result: Record<
      TaskType,
      { modelId: string; available: boolean; missingCapability?: string }
    > = {} as Record<
      TaskType,
      { modelId: string; available: boolean; missingCapability?: string }
    >;
    for (const taskType of ALL_TASK_TYPES) {
      result[taskType] = {
        modelId: tasks[taskType] || '',
        available: !!tasks[taskType],
      };
    }
    return result;
  }

  /**
   * 校验任务分工：检查分配的模型是否具备对应能力
   *
   * 对每个有特定能力要求的任务（如 image 需要 image_generation），
   * 检查 DB 中注册的模型是否包含所需 capability。
   * 仅校验的任务返回缺失信息，chat 类任务（chat/coding/translation/quick/agent/scheduled/local）
   * 无特定能力要求，始终通过。
   *
   * @returns 校验结果列表，仅包含不通过的任务
   */
  async validateTaskAssignment(): Promise<
    Array<{
      taskType: TaskType;
      modelId: string;
      requiredCapability: string;
      missing: boolean;
    }>
  > {
    const tasks = this.readTasks();
    const issues: Array<{
      taskType: TaskType;
      modelId: string;
      requiredCapability: string;
      missing: boolean;
    }> = [];

    try {
      const { modelPricingService } =
        await import('./models/ModelPricingService');
      await modelPricingService.initialize();
      const allModels = await modelPricingService.getAllPricing();

      // 遍历所有需要特定能力的任务类型
      for (const taskType of ALL_TASK_TYPES) {
        const requiredCaps = getTaskCapabilities(taskType);
        if (requiredCaps.length === 0) continue;

        const modelId = (tasks as Record<string, string>)[taskType];
        if (!modelId) continue;

        const model = allModels.find(
          (m) => m.id === modelId || m.modelId === modelId
        );
        if (!model) {
          // 模型不存在
          for (const cap of requiredCaps) {
            issues.push({
              taskType,
              modelId,
              requiredCapability: cap,
              missing: true,
            });
          }
          logger.warning(
            `ModelRouter: 任务 ${taskType} 的模型 ${modelId} 不存在`
          );
          continue;
        }

        // 检查每个必需能力
        for (const cap of requiredCaps) {
          if (!model.capabilities?.includes(cap)) {
            issues.push({
              taskType,
              modelId,
              requiredCapability: cap,
              missing: true,
            });
            logger.warning(
              `ModelRouter: 任务 ${taskType} 的模型 ${modelId} 缺少所需能力 ${cap}`
            );
          }
        }
      }
    } catch (err) {
      await handleError(err, {
        module: 'ai:modelRouter',
        action: 'validateTaskAssignment',
      });
      logger.warning('ModelRouter: 任务分工校验异常', {
        error: (err as Error).message,
      });
    }

    return issues;
  }
}

export const modelRouter = ModelRouter.getInstance();
