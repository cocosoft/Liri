/**
 * ProviderManager 公开类型（P2 切片 11 / issue #1464 自 ProviderManager.ts 抽出）
 */
/** 供应商类型 */
export type ProviderType =
  | 'openai'
  | 'deepseek'
  | 'anthropic'
  | 'google'
  | 'ollama'
  | 'llamacpp'
  | 'moonshot'
  | 'grok'
  | 'bedrock'
  | 'vertex'
  | 'azure'
  | 'custom'
  | 'openrouter'
  | 'siliconflow'
  // 媒体生成供应商（图像/视频等）
  | 'fal'
  | 'stability'
  | 'replicate'
  | 'comfy'
  // 国内视频生成供应商（异步任务模式，官方直连）
  | 'kling'
  | 'volcengine'
  | 'vidu'
  | 'minimax'
  | 'dashscope';

/** 供应商分类 */
export type ProviderCategory =
  | 'official'
  | 'aggregator'
  | 'third_party'
  | 'cn_official';

/** 供应商记录 */
export interface ProviderRecord {
  /** 唯一ID */
  id: string;
  /** 供应商名称 */
  name: string;
  /** 供应商类型 */
  providerType: ProviderType;
  /** API基础URL */
  baseUrl: string;
  /** API密钥（已加密或从环境变量引用） */
  apiKey?: string;
  /** 模型列表URL覆盖 */
  modelsUrl?: string;
  /** 自定义请求头 */
  headers?: Record<string, string>;
  /** 是否激活 */
  isActive: boolean;
  /** 排序索引 */
  sortIndex: number;
  /** 备注 */
  notes?: string;
  /** 图标 */
  icon?: string;
  /** 图标颜色 */
  iconColor?: string;
  /** 是否需要认证（API Key） */
  requiresAuth: boolean;
  /** 供应商分类（官方、聚合、第三方、国内官方） */
  category?: ProviderCategory;
  /** 创建时间 */
  createdAt: number;
  /** 更新时间 */
  updatedAt: number;
}

/** 创建供应商参数 */
export interface CreateProviderParams {
  id?: string;
  name: string;
  providerType: ProviderType;
  baseUrl: string;
  apiKey?: string;
  modelsUrl?: string;
  headers?: Record<string, string>;
  isActive?: boolean;
  sortIndex?: number;
  notes?: string;
  icon?: string;
  iconColor?: string;
  requiresAuth?: boolean;
  category?: ProviderCategory;
}

/** 更新供应商参数 */
export interface UpdateProviderParams {
  name?: string;
  providerType?: ProviderType;
  baseUrl?: string;
  /**
   * API Key（P0 凭据迁移 2026-08-28）
   * - undefined → 不修改
   * - ''（空串）→ 保留现有凭据（前端编辑表单不误清）
   * - null → 显式清除凭据
   * - 非空 → 更新凭据（存入独立 CredentialStore，DB 仅存占位标记）
   */
  apiKey?: string | null;
  modelsUrl?: string;
  headers?: Record<string, string>;
  isActive?: boolean;
  sortIndex?: number;
  notes?: string;
  icon?: string;
  iconColor?: string;
  requiresAuth?: boolean;
  category?: ProviderCategory;
  /** D9 乐观并发：更新前读取到的 updated_at（秒级）。提供时做版本校验，stale write 拒绝 */
  expectedRevision?: number;
}

/** 供应商列表查询过滤器 */
export interface ProviderListFilter {
  providerType?: ProviderType;
  isActive?: boolean;
  search?: string;
}
