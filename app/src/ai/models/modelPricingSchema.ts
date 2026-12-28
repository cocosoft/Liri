/**
 * ModelPricingService 类型、行映射与表常量（P2 切片 48 / issue #1803 自 ModelPricingService.ts 抽出）
 */
import type { BillingMode, TimeBasedPrice } from '@openliri/kernel/pricing.js';

/** sqlite3 db.run() 回调中的 this 上下文 */
export interface SqliteRunContext {
  changes: number;
  lastID: number;
}

export const REGISTRY_TABLE = 'model_registry';
export const OLD_PRICING_TABLE = 'model_pricing';

/** 数据库行原始列名 → 接口字段名映射 */
export const COLUMN_MAP: Record<string, string> = {
  model_id: 'modelId',
  display_name: 'displayName',
  context_window: 'contextWindow',
  max_output_tokens: 'maxOutputTokens',
  max_pixels: 'maxPixels',
  input_price: 'inputCostPerMillion',
  output_price: 'outputCostPerMillion',
  cache_read_price: 'cacheReadCostPerMillion',
  cache_write_price: 'cacheWriteCostPerMillion',
  cost_multiplier: 'costMultiplier',
  pricing_source: 'pricingSource',
  is_custom: 'isCustom',
  provider_id: 'providerId',
  provider_mappings: 'providerMappings',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};

export interface ModelPricingRecord {
  id: string;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  /**
   * 生图单张最大像素数（宽 × 高）。
   * `0` = 未配置（不做本地预检，交由供应商校验）。
   * 2026-12-06：真机请求 1088×1920（2,088,960 像素）被供应商 400 拒绝 ⇒ 需要模型级上限。
   */
  maxPixels: number;
  capabilities: string[];
  /** JSON: {"firstParty":"gpt-4o","openai":"gpt-4o"} */
  providerMappings: Record<string, string>;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion: number;
  cacheWriteCostPerMillion: number;
  costMultiplier: number;
  pricingSource: string;
  isCustom: boolean;
  providerId: string;
  enabled: boolean;
  /** 计费模式（默认 'token'） */
  billingMode: BillingMode;
  /** 按次计价单价（美元/请求，仅 billingMode 含 per_request 时生效） */
  pricePerRequest: number;
  /** 分时价格（JSON 数组，默认 []） */
  timeBasedPricing: TimeBasedPrice[];
  createdAt: number;
  updatedAt: number;
}

/** 创建/更新模型参数 */
export interface UpsertPricingParams {
  modelId: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 生图单张最大像素数；`0`/缺省 = 未配置 */
  maxPixels?: number;
  capabilities?: string[];
  providerMappings?: Record<string, string>;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  costMultiplier?: number;
  pricingSource?: string;
  providerId?: string;
  enabled?: boolean;
  /** 是否为用户自定义模型（is_custom=1，官方价格同步不覆盖） */
  isCustom?: boolean;
  billingMode?: BillingMode;
  pricePerRequest?: number;
  timeBasedPricing?: TimeBasedPrice[];
}

/** 将数据库行转为 ModelPricingRecord */
export function rowToRecord(row: Record<string, unknown>): ModelPricingRecord {
  let capabilities: string[] = [];
  try {
    const raw = row.capabilities as string;
    if (raw) capabilities = JSON.parse(raw);
  } catch (err) {
    /* 静默忽略 */
  }

  let providerMappings: Record<string, string> = {};
  try {
    const raw = row.provider_mappings as string;
    if (raw) providerMappings = JSON.parse(raw);
  } catch (err) {
    /* 静默忽略 */
  }

  let timeBasedPricing: TimeBasedPrice[] = [];
  try {
    const raw = row.time_based_pricing as string;
    if (raw) timeBasedPricing = JSON.parse(raw);
  } catch (err) {
    /* 静默忽略 */
  }

  const rawPricingSource = (row.pricing_source as string) || 'default';

  return {
    id: row.id as string,
    modelId: row.model_id as string,
    displayName: row.display_name as string,
    contextWindow: (row.context_window as number) || 200000,
    maxOutputTokens: (row.max_output_tokens as number) || 8192,
    maxPixels: (row.max_pixels as number) || 0,
    capabilities,
    providerMappings,
    inputCostPerMillion: (row.input_price as number) || 0,
    outputCostPerMillion: (row.output_price as number) || 0,
    cacheReadCostPerMillion: (row.cache_read_price as number) || 0,
    cacheWriteCostPerMillion: (row.cache_write_price as number) || 0,
    costMultiplier: (row.cost_multiplier as number) ?? 1.0,
    // 历史定价面板写入的非法值 'custom' 归一为规范值 'manual'
    pricingSource: rawPricingSource === 'custom' ? 'manual' : rawPricingSource,
    isCustom: (row.is_custom as number) === 1,
    providerId: (row.provider_id as string) || '',
    enabled: (row.enabled as number) !== 0,
    billingMode: (row.billing_mode as BillingMode) || 'token',
    pricePerRequest: (row.price_per_request as number) || 0,
    timeBasedPricing,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

/**
 * 模型注册表服务（单一数据源）
 *
 * 所有模型数据（定义、定价、启停）统一由 model_registry 表管理。
 * YAML 仅在首次启动时作为种子数据写入，之后所有读写以 DB 为准。
 */
