/**
 * BaseAIProvider 静态 CA/HTTP 辅助基类（P3-3 #1824/#1826 自 BaseAIProvider.ts 抽出）
 */
import { handleError } from '@openliri/infra/error/handleError';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { shouldLogLatencyAtInfo } from './providerLatencyNotice.js';
import {
  isInsufficientBalanceError,
  providerBalanceCircuitRemaining,
  tripProviderBalanceCircuit,
  ProviderBalanceCircuitOpenError,
} from './providerCircuitBreaker';
import {
  getCACertificates,
  findCACertFilePath,
} from '@openliri/infra/utils/caCerts';
import {
  resolveStreamReadRetryBudget,
  describeChatFinishReason,
  DEFAULT_RETRY_CONFIG,
  TASK_TO_ROUTE,
  streamReadState,
  TTFB_SLOW_NOTICE,
  STREAM_SLOW_NOTICE,
  CHAT_SLOW_NOTICE,
  SSEFormat,
} from './baseProviderSupport';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('ai:baseProvider');

export abstract class BaseAIProviderHttpBase {
  private static _caDispatcher: import('undici').Agent | undefined | null =
    null;

  /**
   * 缓存的自定义 CA 证书文件路径（供 Bun fetch 的 tls.ca 注入）。
   * null 表示已查找过但未找到（避免重复 IO）；string 为找到的证书路径。
   */
  private static _caCertFilePath: string | null | undefined = undefined;

  /**
   * P2-1（2026-11-04）：「已注入 tls.ca 证书」提示**每进程只打一次**。
   *
   * 该提示原本在**每次请求**的 `injectCADispatcher()` 里打 —— 实测窗口内同一行
   * **4 494 条**（值恒定、零信息增量）。配置类事实只需一次，后续可从证书诊断接口查。
   */
  private static _tlsCaLogged = false;

  /**
   * 获取带有系统 CA 证书的 undici fetch dispatcher。
   *
   * 优先从 NODE_EXTRA_CA_CERTS 环境变量读取，其次从系统默认 CA 路径读取。
   * 仅在成功加载 CA 证书时返回 Agent，否则返回 undefined（使用默认行为）。
   *
   * 注意：undici 仅在 Node.js 18+ 环境中可用（Bun 等其他运行时可能没有）。
   *
   * @returns undici Agent dispatcher，或 undefined（使用默认 fetch）
   */
  private static getFetchDispatcher(): import('undici').Agent | undefined {
    if (BaseAIProviderHttpBase._caDispatcher !== null) {
      return BaseAIProviderHttpBase._caDispatcher;
    }

    try {
      const caCerts = getCACertificates();
      if (caCerts && caCerts.length > 0) {
        // 动态导入 undici（Node.js 18+ 内置，Bun 等其他运行时不可用）

        const { Agent } = require('undici') as typeof import('undici');

        BaseAIProviderHttpBase._caDispatcher = new Agent({
          connect: {
            ca: caCerts,
          },
        });

        logger.info('BaseAIProvider · 已加载系统 CA 证书 dispatcher', {
          certCount: caCerts.length,
        });

        return BaseAIProviderHttpBase._caDispatcher;
      }
    } catch (err) {
      // undici 不可用或 CA 加载失败，回退到默认证书行为（不注入 dispatcher）
    }

    BaseAIProviderHttpBase._caDispatcher = undefined;
    return undefined;
  }

  /**
   * 将 CA 证书注入到 RequestInit 中，兼容两种运行时：
   * - Node.js：通过 undici `dispatcher` 注入 Agent（`connect.ca` 接受 PEM 字符串）
   * - Bun：通过原生 `tls.ca` 选项注入（`Bun.file()` 路径形式，Bun 1.0+ 支持）
   *
   * 不会修改传入的 init 对象，返回新对象或原对象。
   * 两种注入方式互不冲突——Bun 忽略 dispatcher，Node 忽略 tls.ca。
   *
   * @param init - 原始 RequestInit
   * @returns 注入了 CA 证书的 RequestInit
   */
  private static injectCADispatcher(init?: RequestInit): RequestInit {
    const result = { ...(init ?? {}) } as RequestInit;

    // 1. undici dispatcher 注入（Node.js）
    const dispatcher = BaseAIProviderHttpBase.getFetchDispatcher();
    if (dispatcher) {
      (result as Record<string, unknown>).dispatcher = dispatcher;
    }

    // 2. Bun 原生 tls.ca 注入
    const tlsCA = BaseAIProviderHttpBase.getBunTlsCA();
    if (tlsCA) {
      (result as Record<string, unknown>).tls = tlsCA;
    }

    return result;
  }

  /**
   * 获取 Bun 原生 fetch 的 tls.ca 配置（仅 Bun 运行时生效）。
   *
   * Bun 的 fetch 使用 BoringSSL 作为 TLS 栈，与 Node.js 的 OpenSSL 共享
   * 不同的 CA 信任列表。通过 `tls: { ca: [Bun.file(path)] }` 可将系统 CA
   * 证书注入到 Bun 的 TLS 验证中，解决 "unknown certificate verification error"
   * 等 SSL 验证失败问题（2026-08-17）。
   *
   * @returns `{ ca: [BunFile] }` 或 undefined（非 Bun 运行时 / 未找到 CA 证书）
   */
  private static getBunTlsCA(): { ca: unknown[] } | undefined {
    // 非 Bun 运行时直接返回
    if (typeof Bun === 'undefined' || typeof Bun.file !== 'function') {
      return undefined;
    }

    // 首次查找后缓存结果（避免重复 IO）
    if (BaseAIProviderHttpBase._caCertFilePath === undefined) {
      BaseAIProviderHttpBase._caCertFilePath = findCACertFilePath() ?? null;
    }

    if (!BaseAIProviderHttpBase._caCertFilePath) {
      return undefined;
    }

    // P2-1：配置类事实**每进程一次**（见 `_tlsCaLogged` 注释）
    if (!BaseAIProviderHttpBase._tlsCaLogged) {
      BaseAIProviderHttpBase._tlsCaLogged = true;
      logger.info('BaseAIProvider · 已注入 Bun 原生 tls.ca 证书', {
        path: BaseAIProviderHttpBase._caCertFilePath,
      });
    }
    return { ca: [Bun.file(BaseAIProviderHttpBase._caCertFilePath)] };
  }

  /**
   * CA 证书注入状态诊断（供 Provider 错误日志输出，排查 SSL 验证失败场景）。
   * - certPath: 已查找到的 CA 证书文件路径（未找到为 null，尚未查找也为 null）
   * - certLoaded: 是否已成功注入（undici dispatcher 或 Bun tls.ca 任一成功）
   */
  static getCaCertDiagnostic(): {
    certPath: string | null;
    certLoaded: boolean;
  } {
    return {
      certPath: BaseAIProviderHttpBase._caCertFilePath ?? null,
      certLoaded:
        (BaseAIProviderHttpBase._caDispatcher !== null &&
          BaseAIProviderHttpBase._caDispatcher !== undefined) ||
        (BaseAIProviderHttpBase._caCertFilePath !== null &&
          BaseAIProviderHttpBase._caCertFilePath !== undefined),
    };
  }

  // ============================================================
  // 带连接重试的 fetch
  // ============================================================

  /**
   * 提取 fetch 底层连接错误信息，兼容两种运行时错误结构（2026-08-17）：
   * - undici/Node：`TypeError("Was there a typo in the url or port?")`，真实原因在
   *   `error.cause.code`（ENOTFOUND/ECONNREFUSED/EAI_AGAIN/ETIMEDOUT，附 hostname/port）
   * - Bun：连接失败抛 `Error("Unable to connect. Is the computer able to access the url?")`，
   *   `code: "ConnectionRefused"` 直接挂在错误对象自身，**无 cause**，也不附 hostname/port
   *
   * @returns 提取到的连接错误码与主机信息；无法识别（HTTP/超时/业务错误）返回 null
   */
  protected static extractFetchCause(error: unknown): {
    code: string;
    hostname: string;
    port: number;
  } | null {
    if (!error || typeof error !== 'object') return null;
    // undici 结构：code 在 error.cause 上；Bun 结构：code 直接挂在 error 上
    const cause = (error as { cause?: unknown }).cause;
    const src =
      cause && typeof cause === 'object' && 'code' in cause
        ? cause
        : (error as { code?: unknown });
    const code = (src as { code?: string }).code;
    if (typeof code !== 'string' || !code) return null;
    const c = src as { hostname?: string; port?: number };
    return { code, hostname: c.hostname ?? '', port: c.port ?? 0 };
  }

  /**
   * 判断是否为可重试的网络连接错误（仅瞬态连接故障）：
   * - undici/Node：`TypeError`
   * - Bun：`Error` 且 `code === 'ConnectionRefused'`（DNS 解析失败/连接被拒绝/TCP 重置统一归此类）
   * 不重试：HTTP 错误响应（正常返回）、超时（DOMException TimeoutError）、业务错误。
   */
  protected static isRetryableConnectError(error: unknown): boolean {
    if (error instanceof TypeError) return true;
    if (error instanceof Error && error.name === 'Error') {
      const code = (error as { code?: unknown }).code;
      return code === 'ConnectionRefused';
    }
    return false;
  }

  /**
   * P1-1（2026-11-04，《运行态问题排查与修复方案》）：**响应体读取阶段**的连接重置。
   *
   * 与 {@link isRetryableConnectError} 分工：后者只覆盖 `fetch()` 本身抛出的**连接期**错误
   * （TypeError / Bun `ConnectionRefused`）；本方法覆盖"响应头已返回、body 读到一半断开"，
   * 典型成因是 keep-alive 长连接被服务端回收后复用（实测 DeepSeek `ECONNRESET` 32 次/窗口，
   * 并连带 `compaction:tier3_fold_batch_error`）。
   *
   * 边界：主动取消（`AbortError`）与业务/HTTP 错误**绝不**归入此类。
   */
  protected static isRetryableBodyResetError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as {
      message?: unknown;
      code?: unknown;
      name?: unknown;
    };
    if (err.name === 'AbortError') return false;
    const code = typeof err.code === 'string' ? err.code : '';
    const message = typeof err.message === 'string' ? err.message : '';
    const haystack = `${code} ${message}`.toUpperCase();
    return (
      haystack.includes('ECONNRESET') ||
      haystack.includes('UND_ERR_SOCKET') ||
      haystack.includes('SOCKET HANG UP') ||
      haystack.includes('EPIPE')
    );
  }

  /**
   * 带连接重试的 fetch 包装（已注入系统 CA 证书 dispatcher）。
   *
   * 仅在网络连接阶段失败时重试（TypeError / Bun ConnectionRefused），
   * 不重试 HTTP 错误响应或超时。
   * 适用场景：Provider API 网关偶发断连、DNS 闪断、TCP 重置等瞬态网络故障。
   * 重试间隔采用线性退避（1s, 2s, 4s...）。
   *
   * @param url - 请求 URL
   * @param init - fetch Init 选项
   * @param maxRetries - 最大重试次数（默认 1，即最多请求 2 次）
   * @returns fetch Response
   */
  protected static async fetchWithConnectionRetry(
    url: string,
    init?: RequestInit,
    maxRetries: number = 1
  ): Promise<Response> {
    let lastError: Error | null = null;

    // 注入系统 CA 证书 dispatcher（解决 Windows SSL 证书验证问题）
    const caInit = BaseAIProviderHttpBase.injectCADispatcher(init);

    // TTFB 耗时统计（2026-08-16）：请求发出到响应头返回（含连接重试）的耗时。
    // 所有 Provider 的 chat/chatStream 均经此入口，一处覆盖全量网络请求，
    // 排查 Provider 慢/断连时可直接看耗时与重试次数。
    const requestStart = Date.now();
    const urlSummary = BaseAIProviderHttpBase.summarizeUrl(url);
    let attempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts = attempt + 1;
      try {
        const response = await fetch(url, caInit);
        const elapsedMs = Date.now() - requestStart;
        const ttfbPayload = {
          url: urlSummary,
          elapsedMs,
          attempts,
          status: response.status,
          ok: response.ok,
        };
        // P2-1：常态 TTFB 走 debug（每次请求一条），慢尾/失败仍 INFO
        if (shouldLogLatencyAtInfo(elapsedMs, TTFB_SLOW_NOTICE, response.ok)) {
          logger.info('provider 请求完成（TTFB）', ttfbPayload);
        } else {
          logger.debug('provider 请求完成（TTFB）', ttfbPayload);
        }
        return response;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // 仅重试网络连接错误（TypeError / Bun ConnectionRefused），不重试：
        // - HTTP 错误响应（response.ok === false 不会 throw，正常返回）
        // - AbortError（DOMException，用户主动取消或超时）
        if (
          BaseAIProviderHttpBase.isRetryableConnectError(error) &&
          attempt < maxRetries
        ) {
          const delay = 1000 * Math.pow(2, attempt);

          // 详细重试日志：记录本次失败原因、重试间隔与底层 cause，
          // 便于排查 Provider 网络抖动/断连是否频繁及退避节奏（2026-08-17）
          const cause = BaseAIProviderHttpBase.extractFetchCause(error);
          logger.warn('provider 请求连接失败，将按退避重试', {
            url: urlSummary,
            elapsedMs: Date.now() - requestStart,
            retryIndex: attempt + 1, // 第几次重试（1-based）
            maxAttempts: maxRetries + 1, // 总尝试次数
            delayMs: delay, // 本次重试前等待间隔（线性退避 1s,2s,4s...）
            nextAttemptMs: Date.now() + delay,
            error: lastError.message,
            causeCode: cause?.code,
            causeHost: cause?.hostname,
            causePort: cause?.port,
          });

          void handleError(error, {
            module: 'ai:baseProvider',
            action: 'fetchRetry',
            context: { url, attempt: attempt + 1, delayMs: delay },
          });

          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          continue;
        }

        // 非 TypeError 错误直接抛出（超时、取消等），记录失败耗时便于排查
        logger.warn('provider 请求失败', {
          url: urlSummary,
          elapsedMs: Date.now() - requestStart,
          attempts,
          errorType: lastError.constructor.name,
          error: lastError.message,
          // fetch 底层连接错误原因（ENOTFOUND/ECONNREFUSED/EAI_AGAIN/ConnectionRefused 等）
          causeCode: BaseAIProviderHttpBase.extractFetchCause(error)?.code,
        });
        throw error;
      }
    }

    // 网络连接错误重试耗尽
    logger.warn('provider 请求失败（连接重试耗尽）', {
      url: urlSummary,
      elapsedMs: Date.now() - requestStart,
      attempts,
      error: lastError?.message ?? String(lastError),
      causeCode: lastError
        ? BaseAIProviderHttpBase.extractFetchCause(lastError)?.code
        : undefined,
    });
    throw lastError;
  }

  /**
   * URL 日志摘要：仅保留 host + pathname（剥离 query/敏感参数并防超长），
   * 供耗时统计日志使用，避免把完整 URL（可能含 token/密钥）写进日志。
   */
  private static summarizeUrl(url: string): string {
    try {
      const u = new URL(url);
      return `${u.host}${u.pathname}`;
    } catch {
      return url.length > 100 ? `${url.slice(0, 100)}…` : url;
    }
  }

  // ============================================================
  // 流式耗时统计
  // ============================================================

  /**
   * 流式请求耗时统计包装器（2026-08-16）：包装 Provider 的 chatStream 生成器，
   * 统一统计流式总耗时与 chunk 数。正常完成打 info，异常/中断打 warn。
   * 各 Provider 的 chatStream 入口用 `yield*` 委托本包装器即可接入，
   * return 值（如 usage）通过 yield* 透传，行为不变。
   *
   * P1-1（2026-11-04）：第二参数改为**工厂**（`() => AsyncGenerator`），以便在
   * **首包前**发生连接重置（`ECONNRESET` / `UND_ERR_SOCKET` / `socket hang up`）时
   * 重建一条流重试一次 —— 已产出 chunk 时**不重试**（无法撤回已下发的内容）。
   *
   * @param createStream 流工厂（每次尝试都新建一条）
   * @param maxRetries   首包前连接重置的最大重试次数（默认 1）
   */
  protected static async *wrapChatStreamMeasure<T, TReturn = void>(
    label: string,
    createStream: () => AsyncGenerator<T, TReturn>,
    maxRetries: number = 1,
    signal?: AbortSignal
  ): AsyncGenerator<T, TReturn> {
    const start = Date.now();
    let chunkCount = 0;
    let attempts = 0;
    /** 收尾原因（P2-1）：canceled = 消费者中途 .return()；由 finally 补 llm.canceled。 */
    let outcome: 'success' | 'error' | 'canceled' = 'canceled';
    // 2026-12-09：Provider 流式调用此前无任何 span（只有日志）⇒ LLM 等待不可观测。
    const otel = getOTelTracing();
    const streamSpan = otel.startSpanSafe('llm.chat_stream', {
      'llm.provider': label,
    });
    let ended = false;
    let activeStream: AsyncGenerator<T, TReturn> | undefined;
    const endStreamSpan = (
      status: SpanStatusCode = SpanStatusCode.OK,
      message?: string
    ): void => {
      if (ended) return;
      ended = true;
      otel.endSpanSafe(streamSpan, status, message);
    };
    // #2738：即使调用链在 abort 后没有级联 `.return()`（消费方被遗弃），
    // 也要在 AbortSignal 触发时结束 provider span 并关闭内层生成器。
    const onAbort = (): void => {
      if (ended) return;
      outcome = 'canceled';
      streamSpan?.setAttribute('llm.canceled', true);
      streamSpan?.setAttribute('llm.aborted', true);
      endStreamSpan(SpanStatusCode.OK);
      void activeStream?.return(undefined as never).catch(() => {});
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      for (let attempt = 0; ; attempt++) {
        attempts = attempt + 1;
        /** 本次尝试已下发的 chunk 数（>0 ⇒ 不可重试） */
        let attemptChunks = 0;
        try {
          // 余额熔断：直接失败，不发请求（与 measureChat 同口径）
          const remainingMs = providerBalanceCircuitRemaining(label);
          if (remainingMs > 0) {
            throw new ProviderBalanceCircuitOpenError(label, remainingMs);
          }
          const stream = createStream();
          activeStream = stream;
          // 必须手动 next() 迭代：for await 会丢弃内部生成器的 return 值，
          // 导致上游 result.value 变 undefined（finalResponse.tool_calls 丢失 → 工具调用不执行）。
          let result = await stream.next();
          while (!result.done) {
            attemptChunks++;
            chunkCount++;
            yield result.value as T;
            result = await stream.next();
          }
          const streamElapsedMs = Date.now() - start;
          const streamPayload = {
            provider: label,
            elapsedMs: streamElapsedMs,
            chunkCount,
            attempts,
          };
          // P2-1：常态流完成走 debug；**长流**（≥5s，约 7%）仍 INFO
          if (shouldLogLatencyAtInfo(streamElapsedMs, STREAM_SLOW_NOTICE)) {
            logger.info('provider 流式完成', streamPayload);
          } else {
            logger.debug('provider 流式完成', streamPayload);
          }
          streamSpan?.setAttribute('llm.attempts', attempts);
          streamSpan?.setAttribute('llm.chunk_count', chunkCount);
          outcome = 'success';
          endStreamSpan(SpanStatusCode.OK);
          return result.value;
        } catch (error) {
          if (
            error instanceof ProviderBalanceCircuitOpenError ||
            isInsufficientBalanceError(error)
          ) {
            streamSpan?.setAttribute('llm.circuit_breaker', 'balance');
          }
          // 余额/配额不足 ⇒ 打开短期熔断，后续调用立即失败（不再逐条撞 402）
          if (isInsufficientBalanceError(error)) {
            tripProviderBalanceCircuit(label);
            logger.warning('provider 余额熔断已开启', {
              provider: label,
              ttlMs: 5 * 60_000,
            });
          } else if (
            // P1-1：只有"首包前"的连接重置可安全重试（已产出的 chunk 撤不回）
            attemptChunks === 0 &&
            attempt < maxRetries &&
            BaseAIProviderHttpBase.isRetryableBodyResetError(error)
          ) {
            logger.warn('provider 流式首包前连接中断，将重试一次', {
              provider: label,
              elapsedMs: Date.now() - start,
              attempt: attempt + 1,
              maxAttempts: maxRetries + 1,
              error: error instanceof Error ? error.message : String(error),
            });
            await new Promise<void>((resolve) => setTimeout(resolve, 1000));
            continue;
          }
          logger.warn('provider 流式失败', {
            provider: label,
            elapsedMs: Date.now() - start,
            chunkCount,
            attempts,
            error: error instanceof Error ? error.message : String(error),
          });
          outcome = 'error';
          endStreamSpan(
            SpanStatusCode.ERROR,
            error instanceof Error ? error.message : String(error)
          );
          throw error;
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      activeStream = undefined;
      // 消费者中途 .return() 不进成功/catch ⇒ finally 必达收尾；P2-1 标记 llm.canceled。
      if (outcome === 'canceled') {
        streamSpan?.setAttribute('llm.canceled', true);
      }
      endStreamSpan(SpanStatusCode.OK);
    }
  }

  /**
   * 非流式聊天请求耗时统计（2026-08-16）：包装 Provider 的 chat 方法，
   * 统计从入口到响应完成的耗时。正常完成打 info，失败打 warn。
   * 各 Provider 的 chat 入口用 `measureChat(label, () => this.xxx(...))`
   * 接入即可，返回值透传，行为不变。
   *
   * P1-1（2026-11-04）：响应体读取阶段的连接重置（`ECONNRESET` / `UND_ERR_SOCKET`）重试一次
   * —— 与流式不同，非流式调用失败时**没有任何内容下发**，重试是幂等的（代价是可能重复计费一次）。
   *
   * @param maxRetries 连接重置的最大重试次数（默认 1；其它错误一律不重试）
   */
  protected static async measureChat<T>(
    label: string,
    fn: () => Promise<T>,
    maxRetries: number = 1
  ): Promise<T> {
    const start = Date.now();
    // 2026-12-09：非流式调用补 span（此前只有日志，LLM 等待不可观测）。
    const otel = getOTelTracing();
    const chatSpan = otel.startSpanSafe('llm.chat', {
      'llm.provider': label,
    });
    for (let attempt = 0; ; attempt++) {
      try {
        // 余额熔断：直接失败，不发请求（避免批量链路逐条撞 402）
        const remainingMs = providerBalanceCircuitRemaining(label);
        if (remainingMs > 0) {
          throw new ProviderBalanceCircuitOpenError(label, remainingMs);
        }
        const result = await fn();
        const chatElapsedMs = Date.now() - start;
        const chatPayload = {
          provider: label,
          elapsedMs: chatElapsedMs,
          attempts: attempt + 1,
          // 2026-11-28：结束原因入日志（此前只有 provider/elapsedMs/attempts ⇒
          // "是否因输出上限结束"事后无从判定，只能靠全量日志反推）
          ...describeChatFinishReason(result),
        };
        // P2-1：常态非流完成走 debug；**慢请求**（≥15s，约 5.5%）仍 INFO
        if (shouldLogLatencyAtInfo(chatElapsedMs, CHAT_SLOW_NOTICE)) {
          logger.info('provider 聊天完成', chatPayload);
        } else {
          logger.debug('provider 聊天完成', chatPayload);
        }
        chatSpan?.setAttribute('llm.attempts', attempt + 1);
        otel.endSpanSafe(chatSpan, SpanStatusCode.OK);
        return result;
      } catch (error) {
        if (
          error instanceof ProviderBalanceCircuitOpenError ||
          isInsufficientBalanceError(error)
        ) {
          chatSpan?.setAttribute('llm.circuit_breaker', 'balance');
        }
        // 余额/配额不足 ⇒ 打开短期熔断（熔断期内的调用在上方直接失败，不再产生网络请求）
        if (isInsufficientBalanceError(error)) {
          tripProviderBalanceCircuit(label);
          logger.warning('provider 余额熔断已开启', {
            provider: label,
            ttlMs: 5 * 60_000,
          });
        } else if (
          attempt < maxRetries &&
          BaseAIProviderHttpBase.isRetryableBodyResetError(error)
        ) {
          logger.warn('provider 聊天响应中断，将重试一次', {
            provider: label,
            elapsedMs: Date.now() - start,
            attempt: attempt + 1,
            maxAttempts: maxRetries + 1,
            error: error instanceof Error ? error.message : String(error),
          });
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        logger.warn('provider 聊天失败', {
          provider: label,
          elapsedMs: Date.now() - start,
          attempts: attempt + 1,
          error: error instanceof Error ? error.message : String(error),
        });
        otel.endSpanSafe(
          chatSpan,
          SpanStatusCode.ERROR,
          error instanceof Error ? error.message : String(error)
        );
        throw error;
      }
    }
  }

  // ============================================================
  // 预连接
  // ============================================================

  /**
   * 预连接到 Provider 端点（发送 HEAD 请求预热连接池）。
   * 失败不抛出，仅静默忽略。
   */
}
