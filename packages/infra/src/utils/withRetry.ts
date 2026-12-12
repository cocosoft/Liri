/**
 * 请求重试机制
 * 为API调用提供自动重试能力，支持指数退避
 *
 * ════════════════════════════════════════════════════
 * 项目标准重试实现（2026-06 架构治理统一）
 * 所有模块应优先使用本模块的 withRetry 进行重试，
 * 避免自行实现重试逻辑。
 * ════════════════════════════════════════════════════
 *
 * 已知变体（待合并）：
 * - query/withRetry.ts — 查询层专用，含 CannotRetryError
 * - streaming/retry.ts — 流式重试
 * - bridge/api/BridgeApi.ts — Bridge API 内部重试
 * */

import { getLogger } from '@openliri/kernel/loggerFacade';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/kernel/errors';
import { handleError } from '@openliri/kernel/errorHandler';

const logger = getLogger('utils:withRetry');

export interface RetryConfig {
  maxRetries: number;
  backoffMultiplier: number;
  initialDelayMs: number;
  maxDelayMs: number;
  retryableStatusCodes: number[];
  retryableErrors: string[];
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  backoffMultiplier: 2,
  initialDelayMs: 1000,
  maxDelayMs: 30000,
  retryableStatusCodes: [408, 429, 500, 502, 503, 504],
  retryableErrors: [
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    'ENETUNREACH',
    'EAI_AGAIN',
    'socket hang up',
    'Network Error',
    'Failed to fetch',
  ],
};

export interface RetryState {
  attempt: number;
  totalRetries: number;
  lastError?: Error;
  startTime: number;
  endTime?: number;
}

export interface RetryResult<T> {
  success: boolean;
  result?: T;
  error?: Error;
  state: RetryState;
}

export class RetryableError extends AppError {
  constructor(
    message: string,
    public originalError?: Error,
    public statusCode?: number
  ) {
    super(message, ErrorCategory.NETWORK, ErrorSeverity.MEDIUM);
    this.name = 'RetryableError';
  }
}

/**
 * 是否可重试。
 *
 * **语义判据唯一事实源 = `categorizeAPIError()`**（同一语义只允许一个定义点，见 R48-001）。
 * 本函数只负责两件事：
 *  1. `RetryableError`：调用方已显式声明「这次失败值得重走」⇒ 直接放行；
 *  2. `config` 里的 `retryableStatusCodes` / `retryableErrors`：**调用方增量白名单**
 *     （默认值已被统一分类器覆盖，无自定义调用方；保留字段以维持公开接口与放宽能力）。
 *
 * 2026-12-13 收敛前两侧判据各自实现，差异为 `status=502/504/408`（本函数可重试、
 * 分类器不可重试）与裸 `ETIMEDOUT` 文案（本函数可重试、分类器落 `UNKNOWN`）；
 * 现统一按**并集**判定（只增不减），由 `tests/contract/retryClassificationSnapshot.test.ts` 钉住。
 */
export function isRetryableError(
  error: unknown,
  config: Partial<RetryConfig> = {}
): boolean {
  if (error instanceof RetryableError) {
    return true;
  }

  const fullConfig = { ...DEFAULT_RETRY_CONFIG, ...config };
  const err = error as Record<string, unknown>;

  if (typeof err.status === 'number') {
    if (fullConfig.retryableStatusCodes.includes(err.status)) {
      return true;
    }
    // 白名单未命中：状态码是更强的结构化信号，交给统一分类器（4xx ⇒ 不可重试）
    return categorizeAPIError(error).retryable;
  }

  const errorMessage = typeof err.message === 'string' ? err.message : '';
  for (const retryableError of fullConfig.retryableErrors) {
    if (errorMessage.includes(retryableError)) {
      return true;
    }
  }

  return categorizeAPIError(error).retryable;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  config: Partial<RetryConfig> = {}
): Promise<T> {
  const fullConfig = { ...DEFAULT_RETRY_CONFIG, ...config };
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= fullConfig.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error instanceof Error ? error : new Error(String(error));
      void handleError(lastError, {
        module: 'utils:retry',
        action: 'withRetry',
      });

      if (attempt === fullConfig.maxRetries) {
        throw lastError;
      }

      if (!isRetryableError(error, fullConfig)) {
        throw lastError;
      }

      const delay = calculateBackoffDelay(attempt, fullConfig);
      logger.warning(
        `Attempt ${attempt + 1} failed: ${lastError.message}. Retrying in ${delay}ms...`
      );

      await sleep(delay);
    }
  }

  throw lastError;
}

export async function withRetryAsync<T>(
  fn: () => Promise<T>,
  config: Partial<RetryConfig> = {}
): Promise<RetryResult<T>> {
  const state: RetryState = {
    attempt: 0,
    totalRetries: 0,
    startTime: Date.now(),
  };

  const fullConfig = { ...DEFAULT_RETRY_CONFIG, ...config };

  for (let attempt = 0; attempt <= fullConfig.maxRetries; attempt++) {
    state.attempt = attempt;

    try {
      const result = await fn();
      state.endTime = Date.now();
      state.totalRetries = attempt;

      return {
        success: true,
        result,
        state,
      };
    } catch (error: unknown) {
      state.lastError =
        error instanceof Error ? error : new Error(String(error));
      void handleError(state.lastError, {
        module: 'utils:retry',
        action: 'withRetryAsync',
      });

      if (attempt === fullConfig.maxRetries) {
        state.endTime = Date.now();
        state.totalRetries = attempt;

        return {
          success: false,
          error: state.lastError,
          state,
        };
      }

      if (!isRetryableError(error, fullConfig)) {
        state.endTime = Date.now();
        state.totalRetries = attempt;

        return {
          success: false,
          error: state.lastError,
          state,
        };
      }

      const delay = calculateBackoffDelay(attempt, fullConfig);
      logger.warning(
        `Attempt ${attempt + 1} failed: ${state.lastError.message}. Retrying in ${delay}ms...`
      );

      await sleep(delay);
    }
  }

  return {
    success: false,
    error: state.lastError,
    state,
  };
}

function calculateBackoffDelay(attempt: number, config: RetryConfig): number {
  const delay = Math.min(
    config.initialDelayMs * Math.pow(config.backoffMultiplier, attempt),
    config.maxDelayMs
  );

  const jitter = Math.random() * 0.3 * delay;
  return Math.floor(delay + jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createRetryableFetch(
  config: Partial<RetryConfig> = {}
): typeof fetch {
  return async function retryingFetch(
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> {
    return withRetry(async () => {
      const response = await fetch(input, init);

      if (
        !response.ok &&
        isRetryableError({ status: response.status }, config)
      ) {
        throw new RetryableError(
          `HTTP ${response.status}: ${response.statusText}`,
          undefined,
          response.status
        );
      }

      return response;
    }, config);
  };
}

export class RetryablePromise<T> {
  private fn: () => Promise<T>;
  private config: RetryConfig;

  constructor(fn: () => Promise<T>, config: Partial<RetryConfig> = {}) {
    this.fn = fn;
    this.config = { ...DEFAULT_RETRY_CONFIG, ...config };
  }

  async execute(): Promise<RetryResult<T>> {
    return withRetryAsync(this.fn, this.config);
  }

  static from<T>(
    fn: () => Promise<T>,
    config?: Partial<RetryConfig>
  ): RetryablePromise<T> {
    return new RetryablePromise(fn, config);
  }
}

// ═══════════════════════════════════════════════════════════
// 以下功能从 query/withRetry.ts 和 streaming/retry.ts 合并而来
// ═══════════════════════════════════════════════════════════

/**
 * API 错误分类接口
 * 从 query/withRetry.ts 合并
 */
export interface APIErrorClassification {
  type: RetryableErrorType;
  retryable: boolean;
  retryAfterMs?: number;
}

/**
 * 分类 API 错误（**原因轴**，场景无关）
 * 从 query/withRetry.ts 合并
 *
 * 模块私有：对外只暴露两个入口 —— `classifyError()`（带场景参数）与
 * `categorizeAPIError()`（其 `effect: 'idempotent'` 投影，供既有 LLM 消费方）。
 */
function classifyCause(error: unknown): APIErrorClassification {
  const err = error as Record<string, unknown>;
  const msg = (
    typeof err.message === 'string' ? err.message : ''
  ).toLowerCase();
  const statusCode = err.status || err.statusCode;
  const hasHttpStatus = typeof statusCode === 'number';
  // CS02：结构化判据优先 —— Node/Undici 的 `err.code` 与 `AppError.category`；
  // message 子串只保留给「第三方只给文案、无结构化字段」的兜底。
  const code = typeof err.code === 'string' ? err.code.toUpperCase() : '';

  // 速率限制
  if (
    statusCode === 429 ||
    msg.includes('rate_limit') ||
    msg.includes('rate limit')
  ) {
    const retryAfter =
      err.retryAfterMs ||
      (err.headers as Record<string, unknown>)?.['retry-after'];
    return {
      type: RetryableErrorType.RATE_LIMIT,
      retryable: true,
      retryAfterMs: retryAfter
        ? parseInt(String(retryAfter)) * 1000
        : undefined,
    };
  }

  // 服务过载
  if (statusCode === 529 || msg.includes('overloaded')) {
    return {
      type: RetryableErrorType.OVERLOADED,
      retryable: true,
      retryAfterMs: 5000,
    };
  }

  // 过期连接（结构化 code 优先；message 兜底：部分错误只把码写进文案）
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    msg.includes('econnreset') ||
    msg.includes('epipe')
  ) {
    return {
      type: RetryableErrorType.STALE_CONNECTION,
      retryable: true,
      retryAfterMs: 1000,
    };
  }

  // 其他连接错误（结构化 code 优先；message 兜底）
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ENETUNREACH' ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('eai_again') ||
    msg.includes('enetunreach') ||
    // 第三方 SDK 只给文案、无结构化字段 ⇒ 保留但收窄为完整短语：
    // 原 `includes('connection')` / `includes('network')` 过宽（「connection timeout」
    // 「network quota exceeded」等非连接错误会被误判为可重试）。
    msg.includes('connection reset') ||
    msg.includes('connection refused') ||
    msg.includes('connection failed') ||
    msg.includes('network error') ||
    msg.includes('socket hang up') ||
    msg.includes('failed to fetch')
  ) {
    return {
      type: RetryableErrorType.CONNECTION_ERROR,
      retryable: true,
    };
  }

  // 结构化状态码优先于文案（CS02）：HTTP 语义由状态码决定 ——
  // 否则 504「504 Gateway Timeout」会因文案含 `timeout` 被判成 TIMEOUT（状态才是更强信号）。
  if (statusCode === 500) {
    return {
      type: RetryableErrorType.INTERNAL_SERVER_ERROR,
      retryable: true,
      retryAfterMs: 2000,
    };
  }

  // 服务不可用（503）与上游网关错误（502 网关错误 / 504 网关超时）
  if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return {
      type: RetryableErrorType.SERVICE_UNAVAILABLE,
      retryable: true,
      retryAfterMs: 3000,
    };
  }

  // 超时（结构化 code / 状态码 408 优先；message 只作第三方文案兜底）
  if (
    code === 'ETIMEDOUT' ||
    statusCode === 408 ||
    msg.includes('timeout') ||
    msg.includes('timed out')
  ) {
    return {
      type: RetryableErrorType.TIMEOUT,
      retryable: true,
    };
  }

  // 结构化网络类：`AppError` 的 category 直接给出连接类归因，不再依赖文案字样。
  // 置于「超时」之后 —— 文案已明确指向超时的 AppError（如 `ApiTimeoutError('Request timed out')`）
  // 仍归 TIMEOUT；自带 HTTP 状态的错误已在上面按状态码判定（状态是更具体的结构化信号）。
  if (
    !hasHttpStatus &&
    error instanceof AppError &&
    error.category === ErrorCategory.NETWORK
  ) {
    return {
      type: RetryableErrorType.CONNECTION_ERROR,
      retryable: true,
    };
  }

  // 客户端错误（4xx，除429外）不可重试
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    return {
      type: RetryableErrorType.UNKNOWN,
      retryable: false,
    };
  }

  return {
    type: RetryableErrorType.UNKNOWN,
    retryable: false,
  };
}

// ═══════════════════════════════════════════════════════════
// 场景化分类契约（2026-12-13，Liri 建议第 4 步）
//
// 同一个失败在两种场景下处置不同，根因不是「判据不同」而是「副作用语义不同」：
//  - `idempotent`（LLM 请求）：重发不会产生额外副作用 ⇒ 网络类失败可重试；
//  - `at-most-once`（通道出站 / 写入）：请求可能已发出 ⇒ 重试会重复产生副作用
//    ⇒ **只有「尚未发出即失败」的连接类**允许重试。
//
// 因此场景必须是**调用方显式声明**的参数，而不是靠「调用哪个函数」隐式表达
// （这是 2026-12-13 之前两套分类器分裂的结构性原因）。
// ═══════════════════════════════════════════════════════════

/** 副作用语义 —— 决定同一失败是否可重试（调用方声明，不可推断） */
export type ErrorEffect = 'idempotent' | 'at-most-once';

/** 处置唯一结论 —— 控制流只允许读这一项 */
export type ErrorDisposition = 'retry' | 'fail';

/**
 * 四轴分类结果。
 *
 * | 轴 | 字段 | 回答的问题 |
 * |---|---|---|
 * | Cause | `cause` | 为什么失败（词表 = `RetryableErrorType`，不另立一套） |
 * | Disposition | `disposition` | 该怎么办（`retry` / `fail`，唯一控制流依据） |
 * | Severity | `severity` | 有多严重（**仅**取自 `AppError`，不另建映射表） |
 * | Effect | `effect` | 在什么副作用语义下判定的（场景，调用方声明） |
 */
export interface ErrorClassification {
  cause: RetryableErrorType;
  disposition: ErrorDisposition;
  /** 建议延迟（来自分类结果或 `Retry-After`） */
  retryAfterMs?: number;
  /** 严重度：错误自带 `AppError.severity` 时给出，否则缺省（不臆造） */
  severity?: ErrorSeverity;
  effect: ErrorEffect;
}

/**
 * 分类错误并给出**场景化处置**（唯一契约入口）。
 *
 * `at-most-once` 只对「连接已建立后失败」的两类原因收口为 `fail`
 * （`STALE_CONNECTION` / `TIMEOUT`）：这两类无法判断请求是否已被对端接收，
 * 重试即可能重复产生副作用；`CONNECTION_ERROR`（连接尚未建立）仍可重试。
 */
export function classifyError(
  error: unknown,
  options: { effect: ErrorEffect }
): ErrorClassification {
  const base = classifyCause(error);
  const disposition: ErrorDisposition =
    !base.retryable
      ? 'fail'
      : options.effect === 'at-most-once' &&
          (base.type === RetryableErrorType.STALE_CONNECTION ||
            base.type === RetryableErrorType.TIMEOUT)
        ? 'fail'
        : 'retry';

  return {
    cause: base.type,
    disposition,
    retryAfterMs: base.retryAfterMs,
    severity: error instanceof AppError ? error.severity : undefined,
    effect: options.effect,
  };
}

/**
 * 分类 API 错误（`classifyError` 在 `effect: 'idempotent'` 场景下的投影）。
 *
 * 保留该入口是为了既有 LLM 消费方（`query/withRetry.ts` / `QueryEngine`）零改动，
 * **不是第二套判据**：`retryable === (disposition === 'retry')`，判据唯一。
 */
export function categorizeAPIError(error: unknown): APIErrorClassification {
  const { cause, disposition, retryAfterMs } = classifyError(error, {
    effect: 'idempotent',
  });
  return { type: cause, retryable: disposition === 'retry', retryAfterMs };
}

/**
 * 可重试错误类型枚举
 * 从 query/withRetry.ts 合并
 */
export enum RetryableErrorType {
  RATE_LIMIT = 'rate_limit',
  OVERLOADED = 'overloaded',
  CONNECTION_ERROR = 'connection_error',
  TIMEOUT = 'timeout',
  INTERNAL_SERVER_ERROR = 'internal_server_error',
  SERVICE_UNAVAILABLE = 'service_unavailable',
  STALE_CONNECTION = 'stale_connection',
  UNKNOWN = 'unknown',
}

/**
 * 流式请求断路器
 * 从 streaming/retry.ts 合并
 *
 * 监控连续失败次数，达到阈值后断开（阻止请求），
 * 超时后自动半开恢复。
 */
export class StreamingCircuitBreaker {
  private consecutiveFailures: number = 0;
  private lastFailureTime: number = 0;
  private readonly maxConsecutiveFailures: number;
  private readonly resetTimeoutMs: number;

  constructor(
    maxConsecutiveFailures: number = 3,
    resetTimeoutMs: number = 60000
  ) {
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.resetTimeoutMs = resetTimeoutMs;
  }

  /** 记录一次失败 */
  recordFailure(): void {
    this.consecutiveFailures++;
    this.lastFailureTime = Date.now();
  }

  /** 记录一次成功，重置连续失败计数 */
  recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  /** 断路器是否断开（阻止请求） */
  isOpen(): boolean {
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      const elapsed = Date.now() - this.lastFailureTime;
      if (elapsed >= this.resetTimeoutMs) {
        this.consecutiveFailures = 0;
        return false;
      }
      return true;
    }
    return false;
  }

  /** 当前连续失败次数 */
  getFailureCount(): number {
    return this.consecutiveFailures;
  }

  /** 重置断路器 */
  reset(): void {
    this.consecutiveFailures = 0;
    this.lastFailureTime = 0;
  }
}
