export type BillingMode = "token" | "per_request" | "token_and_per_request";

export interface TimeBasedPrice {
  start: string; // "HH:mm"
  end: string; // "HH:mm"；end < start 表示跨天
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
}

export interface ModelInfo {
  id: string; // UUID（后端返回）—— BREAKING CHANGE: 原为模型名
  modelId: string; // 模型名（新增）
  name: string;
  provider: string;
  providerId?: string;
  // N-40 伴随修复（2026-09-21）：补 `reranking` —— 后端 `deriveModelType()` 会返回
  // 该值（`model_registry` 中确有 reranker 模型，如 BAAI/bge-reranker-v2-m3），
  // 原先此处联合缺它 ⇒ 前端类型契约与 `/v1/models` 实际返回值不符。
  type: "chat" | "embedding" | "image" | "video" | "voice" | "reranking";
  context_length: number;
  /** DB 能力数组（模型编辑/元数据弹窗以真实值展示与保存） */
  capabilities?: string[];
  /** 最大输出 token 数（DB model_registry.max_output_tokens） */
  maxOutputTokens?: number;
  /** 生图单张最大像素数（宽×高；缺省 = 未配置，不做本地预检） */
  maxPixels?: number;
  enabled: boolean;
  requiresAuth?: boolean;
  pricing?: {
    inputPer1M?: number;
    outputPer1M?: number;
    cacheReadPer1M?: number;
    cacheWritePer1M?: number;
    billingMode?: BillingMode;
    pricePerRequest?: number;
    timeBasedPricing?: TimeBasedPrice[];
    /** 定价来源：official=官方价格自动同步 / manual=用户手工配置（官方同步不覆盖） */
    pricingSource?: string;
  };
}

export type ProviderCategory =
  "official" | "aggregator" | "third_party" | "cn_official";

export interface ProviderInfo {
  id: string;
  name: string;
  providerType: string;
  baseUrl: string;
  /** P0 凭据迁移：已配置时为脱敏掩码（非明文），未配置为 undefined */
  apiKey?: string;
  /** P0 凭据迁移：真实凭据是否已配置（安全判断用，替代 apiKey truthy） */
  hasKey?: boolean;
  /** issue #557：是否配置了自定义 headers（值不回显） */
  hasHeaders?: boolean;
  /** issue #557：已配置的 header 键名（不含值） */
  headerKeys?: string[];
  modelsUrl?: string;
  isActive: boolean;
  sortIndex: number;
  requiresAuth: boolean;
  notes?: string;
  icon?: string;
  iconColor?: string;
  category?: ProviderCategory;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderFormData {
  name: string;
  providerType: string;
  baseUrl: string;
  /**
   * P0 凭据迁移：
   * - 新增时：传新 key
   * - 编辑时：非空=更新 key；空串=保留现有；null=清除
   */
  apiKey: string | null;
  modelsUrl: string;
  /** issue #557：自定义请求头；undefined=保持原值，{} 清空 */
  headers?: Record<string, string>;
  notes: string;
  requiresAuth: boolean;
  icon?: string;
  iconColor?: string;
  category?: ProviderCategory;
  /** D9 乐观并发：编辑时携带更新前读取的 updatedAt，后端 stale write 拒绝返回 409 */
  expectedRevision?: number;
}

export interface ProviderPreset {
  name: string;
  websiteUrl?: string;
  apiKeyUrl?: string;
  settingsConfig: ProviderFormData;
  isOfficial: boolean;
  category: ProviderCategory;
  apiFormat: "openai" | "anthropic" | "google" | "custom";
  providerType: string;
  requiresOAuth: boolean;
  modelsUrl?: string;
  endpointCandidates?: string[];
  theme?: {
    icon: string;
    backgroundColor: string;
    textColor: string;
  };
}

export interface EndpointLatency {
  url: string;
  latency?: number;
  status?: number;
  error?: string;
}

export interface CurrentModelInfo {
  modelId: string; // 模型名
  modelUuid: string; // UUID
  provider: string;
  routerTier?: string;
  routingMode?: "dynamic" | "static" | "off";
  taskType: string;
  costThisSession: number;
  availableTasks: Array<{ type: string; label: string; icon: string }>;
  isNonChat?: boolean; // 模型是否有非聊天能力标签，前端据此显示警告
}

export interface TaskModelConfig {
  default?: string;
  chat?: string;
  coding?: string;
  translation?: string;
  quick?: string;
  agent?: string;
  scheduled?: string;
  /** 上下文压缩 / 会话摘要（建议配置响应更快的模型） */
  summary?: string;
  local?: string;
  embedding?: string;
  image?: string;
  vision?: string;
  ocr?: string;
  text_to_video?: string;
  image_to_video?: string;
  video?: string;
  tts?: string;
  stt?: string;
  reranking?: string;
  knowledge_compile?: string;
  /** P3 role 路由（2026-09-06）：generator = 候选生成（研究多视角），verifier = 对抗批评/验证（宜用强档） */
  generator?: string;
  verifier?: string;
}

export interface TaskDefinition {
  type: string;
  label: string;
  description: string;
  icon: string;
}

export interface FetchedModel {
  id: string;
  ownedBy?: string;
}
