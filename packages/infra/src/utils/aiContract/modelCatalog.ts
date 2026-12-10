/**
 * AI 模型目录端口（infra 层，2026-12-10，S5 期 3）
 *
 * **为什么需要**：`packages/tool-media` 的媒体工具需要按任务分工解析模型、按 UUID/modelId
 * 取 DB 模型记录（providerId / capabilities）、按模型取运行时定价；这些实现都在 app 的
 * `ai`（`ModelPricingService` / `ProviderSyncService` / `ModelRouter` / `ModelRegistry`）。
 * 直接 import 会让包反向依赖 `app/src`（R00-001 / package-independence）。
 *
 * **与 `AiRuntimePort` 的分工**：后者只覆盖"路由 / provider 实例 / 用量记账 / AI 服务门面"；
 * 本端口覆盖**模型目录查询**（记录、能力、定价、任务映射），两者都由 app 组合根推送注册。
 *
 * **注入方式**：`app/src/entrypoints/spiWiring.ts`（生产）与
 * `app/tests/setupProjectWorkspacePorts.ts`（测试 preload）注册同一映射。
 *
 * **未注册时** {@link getAiModelCatalogPort} **抛错**（fail-closed）；
 * 可选能力面应先经 {@link hasAiModelCatalogPort} 判断。
 */

/** DB 模型记录的消费侧最小投影（字段与 `ModelPricingRecord` 同源） */
export interface AiModelRecordLike {
  /** DB 主键（UUID 口径） */
  id: string;
  /** 模型标识（modelId 口径） */
  modelId: string;
  /** 供应商 UUID（DB 原始值） */
  providerId: string;
  /** 能力标签（`image_generation` / `video_generation` 等） */
  capabilities: string[];
}

/** 运行时定价投影（`ModelRegistry.PricingEntry` 的子集） */
export interface AiModelPricingLike {
  inputPer1M: number;
  outputPer1M: number;
}

/** 静态模型配置投影（`ALL_MODEL_CONFIGS` 的消费侧子集） */
export interface AiModelConfigLike {
  /** 配置表键 */
  key: string;
  /** 规范模型名（缺省时消费方回退 `key`） */
  firstParty: string;
  contextWindow: number;
  maxOutputTokens: number;
}

/** 任务分工映射：taskType → 模型标识（UUID 或 modelId） */
export type AiTaskModelMap = Record<string, string>;

export interface AiModelCatalogPort {
  /** 全部 DB 模型记录（`modelPricingService.initialize()` + `getAllPricing()` 语义） */
  listModelRecords(): Promise<AiModelRecordLike[]>;
  /** 按 UUID 优先、modelId 兜底取单条记录；不存在返回 `null` */
  getModelRecord(idOrModelId: string): Promise<AiModelRecordLike | null>;
  /** 供应商 UUID → ProviderRegistry 的注册 ID（`ProviderSyncService.getRegistryId`） */
  resolveProviderRegistryId(providerId: string): string | undefined;
  /** 任务分工原始映射（`ModelRouter.getTasks()`） */
  getTaskModelMap(): AiTaskModelMap;
  /** 按任务 + 供应商类型取 provider 专属 API 模型名（`ModelRouter.resolveMapped`） */
  resolveMappedModel(task: string, providerType: string): string | undefined;
  /** 按任务解析模型名（`ModelRouter.resolveAsync`）；无配置返回 `null` */
  resolveTaskModel(task: string): Promise<string | null>;
  /** 模型能力标签（`ModelRegistry.getModel`）；模型不存在返回 `undefined` */
  getModelCapabilities(modelName: string): string[] | undefined;
  /** 运行时定价（同步走缓存；`ModelRegistry.getModelPricing`） */
  getModelPricing(modelName: string): AiModelPricingLike | null;
  /** 运行时定价（DB 兜底；`ModelRegistry.getModelPricingAsync`） */
  getModelPricingAsync(modelName: string): Promise<AiModelPricingLike | null>;
  /** 静态模型配置（`ALL_MODEL_CONFIGS`）；供 tokenBudget 的窗口缓存预填充 */
  listModelConfigs(): AiModelConfigLike[];
  /** 模型上下文窗口（未配置返回 0；与 `AIModelManager.getContextWindow` 同口径） */
  getModelContextWindow(modelName: string): number;
}

let port: AiModelCatalogPort | null = null;

/** 注册实现（组合根调用；重复注册以最后一次为准，便于测试替换） */
export function registerAiModelCatalogPort(next: AiModelCatalogPort): void {
  port = next;
}

/** 取实现；未注册 ⇒ 抛错（fail-closed，不静默降级） */
export function getAiModelCatalogPort(): AiModelCatalogPort {
  if (!port) {
    throw new Error(
      'AiModelCatalogPort 未注册：请在 app 组合根（entrypoints/spiWiring.ts）' +
        '或测试 setup 中调用 registerAiModelCatalogPort()。'
    );
  }
  return port;
}

/** 只读探测（不抛错；供可选能力面判断） */
export function hasAiModelCatalogPort(): boolean {
  return port !== null;
}
