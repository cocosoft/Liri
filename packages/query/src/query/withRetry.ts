/**
 * 查询层重试工具（指数退避 + 529 过载 + 瞬态错误分类）。
 *
 * @deprecated 核心重试功能已迁移至 @openliri/infra/utils/withRetry；新代码优先使用
 *   `@openliri/infra/utils/withRetry` 的 `withRetry` / `withRetryAsync`。
 *   本模块仅保留查询层退避实现（`withRetry` / `RetryConfig` / `DEFAULT_RETRY_CONFIG`），
 *   仅供 `query/QueryEngine.ts` 消费；`classifyError`（场景化契约）/ `categorizeAPIError` /
 *   `RetryableErrorType` / `APIErrorClassification` 以 `@openliri/infra/utils/withRetry`
 *   为唯一事实源（本文件 re-export）。
 *
 *   ⚠️ B 类复核（2026-10-07）：原模块的扩展导出（`withRetryGenerator` /
 *   `withRetryEnhanced` / `withRetryWithTimeout` / `createExponentialBackoffStrategy` /
 *   `createFixedDelayStrategy` / `is529Error` / `isTransientCapacityError` /
 *   `isStaleConnectionError` / `CannotRetryError` / `RetryState` / `RetryResult` /
 *   `MAX_529_RETRIES` 等）经全仓 grep **零消费者** ⇒ 已删除；内部常量与助手收紧为模块私有。
 */

import { classifyError } from '@openliri/infra/utils/withRetry';

const MAX_RETRY_DELAY_MS = 60000;
const JITTER_FACTOR = 0.1;
/** 默认最大重试次数 */
const MAX_RETRIES_DEFAULT = 10;
/** 基础退避延迟（毫秒） */
const BASE_DELAY_MS = 500;

// 分类语义唯一事实源在 infra（query 侧仅转出，不再保留实现）
export {
  categorizeAPIError,
  RetryableErrorType,
} from '@openliri/infra/utils/withRetry';
export type { APIErrorClassification } from '@openliri/infra/utils/withRetry';

/**
 * 重试配置
 */
export interface RetryConfig {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  jitterFactor: number;
  maxTotalRetryTimeMs?: number;
  retryOn?: (error: unknown) => boolean;
  delayCalculator?: (attempt: number, error: unknown) => number;
  onBeforeRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  onAfterRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  onRetryFailed?: (
    error: unknown,
    attempts: number,
    totalDelayMs: number
  ) => void;
}

/**
 * 默认重试配置
 */
export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: MAX_RETRIES_DEFAULT,
  initialDelayMs: BASE_DELAY_MS,
  maxDelayMs: MAX_RETRY_DELAY_MS,
  jitterFactor: JITTER_FACTOR,
};

/**
 * 计算退避延迟
 * @param attempt 重试次数
 * @param config 重试配置
 * @returns 延迟时间（毫秒）
 */
function calculateBackoffDelay(
  attempt: number,
  config: RetryConfig = DEFAULT_RETRY_CONFIG
): number {
  const exponentialDelay = Math.min(
    config.initialDelayMs * Math.pow(2, attempt),
    config.maxDelayMs
  );
  const jitter = exponentialDelay * config.jitterFactor * Math.random();
  return Math.floor(exponentialDelay + jitter);
}

/**
 * 使用重试机制执行异步操作
 * @param operation 要执行的操作
 * @param config 重试配置
 * @param onRetry 重试回调
 * @returns 操作结果
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  config: RetryConfig = DEFAULT_RETRY_CONFIG,
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      // 场景显式声明：LLM 请求幂等 ⇒ 允许重试（`at-most-once` 场景则对
      // 「可能已发出」的连接类失败收口为 fail，见 infra `classifyError`）
      const classification = classifyError(error, { effect: 'idempotent' });

      if (
        classification.disposition === 'fail' ||
        attempt >= config.maxRetries
      ) {
        throw error;
      }

      const delayMs =
        classification.retryAfterMs ?? calculateBackoffDelay(attempt, config);

      if (onRetry) {
        onRetry(error, attempt + 1, delayMs);
      }

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}
