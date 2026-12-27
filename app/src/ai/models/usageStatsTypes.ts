/**
 * UsageStatsService 公开数据类型（P2 切片 10 / issue #1437 自 UsageStatsService.ts 抽出）
 */
/** 使用量汇总 */
export interface UsageSummary {
  totalRequests: number;
  totalCost: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  successRate: number;
}

/** 每日统计 */
export interface DailyStats {
  date: string;
  requestCount: number;
  totalCost: number;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

/** 模型统计 */
export interface ModelStats {
  model: string;
  requestCount: number;
  totalTokens: number;
  totalCost: number;
  avgLatencyMs: number;
}

/** 供应商统计 */
export interface ProviderStats {
  providerId: string;
  providerName: string;
  requestCount: number;
  totalTokens: number;
  totalCost: number;
  successRate: number;
  avgLatencyMs: number;
}

/** 请求日志记录 */
export interface UsageLogRecord {
  /** 主键 */
  id: string;
  /** 模型名称 */
  model: string;
  /** 供应商ID */
  providerId?: string;
  /** 输入 token 数 */
  inputTokens: number;
  /** 输出 token 数 */
  outputTokens: number;
  /** 缓存读取 token 数 */
  cacheReadTokens: number;
  /** 缓存写入 token 数 */
  cacheCreationTokens: number;
  /** 总成本 (USD) */
  costUSD: number;
  /** 延迟 (ms) */
  latencyMs: number;
  /** HTTP 状态码 */
  statusCode: number;
  /** 是否为流式请求 */
  isStreaming: boolean;
  /** 请求时间戳 (秒) */
  timestamp: number;
  /** 错误信息 */
  errorMessage?: string;
}

/** 创建日志记录的参数 */
export interface CreateUsageLogParams {
  model: string;
  providerId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUSD: number;
  latencyMs: number;
  statusCode?: number;
  isStreaming?: boolean;
  errorMessage?: string;
  /** [v1.2] 请求唯一标识，用于与 cost_records 表对账 */
  requestId?: string;
}

/** 查询过滤器 */
export interface UsageLogFilter {
  model?: string;
  providerId?: string;
  startDate?: number;
  endDate?: number;
  statusCode?: number;
  limit?: number;
  offset?: number;
}

/** 分页结果 */
export interface PaginatedLogs {
  data: UsageLogRecord[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * 模型使用量统计服务
 */
