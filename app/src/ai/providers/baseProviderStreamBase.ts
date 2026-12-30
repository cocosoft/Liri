/**
 * BaseAIProvider 字段/退避/流式读取基类（P3-3 #1824/#1826 自 BaseAIProvider.ts 抽出）
 */
import type {
  AIProvider,
  ChatOptions,
  ProviderCapabilities,
  ProviderConfig,
  ProviderValidationResult,
  ThinkingProviderChunk,
} from './AIProvider';
import type { IToolExecutor, ToolRegistry } from '../interfaces/ToolExecutor';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import {
  parseToolCallArguments,
  type PendingToolCall,
} from './streamToolCalls';
import { TransportProviderAdapter } from '../transports/TransportProviderAdapter';
import type { TransportStreamEvent } from '../transports/types';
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
import type { BaseProviderOptions, RetryConfig } from './baseProviderSupport';
import { BaseAIProviderHttpBase } from './baseProviderHttpBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('ai:baseProvider');

export abstract class BaseAIProviderStreamBase extends BaseAIProviderHttpBase {
  readonly id: string;
  readonly displayName: string;

  /** 构造选项（只读，子类可通过 this.options 访问） */
  protected readonly options: BaseProviderOptions;

  /** Transport 适配器实例 */
  protected transport: TransportProviderAdapter | null;

  /** 工具注册表 */
  protected toolRegistry: ToolRegistry | null = null;

  /** 工具执行器 */
  protected toolExecutor: IToolExecutor | null = null;

  /** Provider 能力声明（子类在构造函数中设置） */
  public capabilities: ProviderCapabilities = {};

  /**
   * 供应商身份（余额熔断键 + 日志/错误文案里的供应商名）。
   *
   * **不要在各子类入口写死字面量**（原为 `measureChat('OpenAI', …)`）：所有未在
   * `ProviderFactory` 里显式列出的 `providerType`（siliconflow / deepseek / zhipu …）
   * 都走 `OpenAIProvider` 这个兼容实现，写死 `'OpenAI'` 会让
   * ① 文案把真实供应商说成 OpenAI（实测：SiliconFlow 402 报成「供应商「OpenAI」」）；
   * ② 熔断键共用一格 ⇒ 一家欠费把其余兼容供应商一起熔断 5 分钟。
   *
   * 取 `displayName`：DB 同步的实例（`ProviderSyncService`）会用供应商记录名覆盖它
   * （如 `SiliconFlow`），可读性最好；缺失时退回 `id`（`providerId`，同一实例内恒定）。
   */
  protected get providerLabel(): string {
    return this.displayName || this.id;
  }

  /** 连续 529 错误计数（用于指数退避） */
  protected consecutive529Errors: number = 0;

  /** 重试配置 */
  protected retryConfig: RetryConfig;

  // ============================================================
  // 构造函数
  // ============================================================

  /**
   * 初始化 Provider 实例。
   * 构造函数回退链：DB 持久化 > 环境变量（两层，无 config 层）。
   *
   * @param options - 基础选项（providerId, displayName, defaultBaseUrl, envApiKey 等）
   * @param _extraConfig - 子类特有扩展配置（可选）
   */
  constructor(
    options: BaseProviderOptions,
    _extraConfig?: Record<string, unknown>
  ) {
    super();
    this.id = options.providerId;
    this.displayName = options.displayName;
    this.options = options;
    this.transport = options.transport || null;
    this.retryConfig = { ...DEFAULT_RETRY_CONFIG };
  }

  // ============================================================
  // 模型解析
  // ============================================================

  /**
   * 解析当前使用的模型名。
   *
   * 优先级：
   *   1. ChatOptions.model
   *   2. options.defaultModel（构造函数传入）
   *   3. ModelRouter.resolveMapped(taskType, providerId)
   *   4. ModelRouter.resolve('chat')
   *
   * 若全部为空，抛 AppError（拒绝静默空值）。
   *
   * @param taskType - 任务类型（可选，用于 ModelRouter 路由）
   * @param options - 本次调用的 ChatOptions
   * @returns 模型名（非空）
   */

  protected abstract parseOpenaiSSELine(
    json: Record<string, unknown>,
    onEvent: (event: TransportStreamEvent) => void,
    pendingToolCalls?: Map<number, PendingToolCall>
  ): void;
  protected abstract parseAnthropicSSELine(
    json: Record<string, unknown>,
    onEvent: (event: TransportStreamEvent) => void,
    pendingToolCalls?: Map<number, PendingToolCall>
  ): void;
  protected abstract parseGoogleSSELine(
    json: Record<string, unknown>,
    onEvent: (event: TransportStreamEvent) => void
  ): void;

  shouldBackOff(status: number): boolean {
    return status === 529 || status === 429;
  }

  /**
   * 带指数退避的异步重试。
   *
   * 对 529/429 状态码自动退避重试，延迟时间随尝试次数和连续 529 计数增长。
   * 非退避错误直接抛出，不重试。
   *
   * @param fn - 需要重试的异步函数
   * @param config - 可选的重试配置覆盖
   * @returns 函数的返回值
   */
  async withRetry<T>(
    fn: () => Promise<T>,
    config?: Partial<RetryConfig>
  ): Promise<T> {
    const cfg = { ...this.retryConfig, ...config };
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error: unknown) {
        lastError = error as Error;

        if (attempt >= cfg.maxRetries) break;

        const err = error as Record<string, unknown>;
        const status = (err?.status || err?.statusCode || 0) as number;
        if (!this.shouldBackOff(status)) {
          // 非退避错误，直接抛出
          throw error;
        }

        if (status === 529) {
          this.consecutive529Errors++;
        }

        const delay = Math.min(
          cfg.baseDelayMs * Math.pow(2, attempt + this.consecutive529Errors),
          cfg.maxDelayMs
        );

        logger.warning(
          `重试 ${this.id} 请求 (attempt ${attempt + 1}/${cfg.maxRetries})`,
          { status, delayMs: delay }
        );

        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }

    throw lastError;
  }

  // ============================================================
  // CA 证书 dispatcher（解决 Windows 环境下 SSL 证书验证失败问题）
  // ============================================================

  /** 缓存的自定义 undici Agent dispatcher（已注入系统 CA 证书） */

  protected async readStreamChunkWithTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    timeoutMs: number = 90_000,
    timeoutRetries: number = 2
  ): Promise<{ done: boolean; value: Uint8Array | undefined }> {
    // 每次流式调用共享的读取诊断状态（按 reader 隔离）
    let state = streamReadState.get(reader);
    if (!state) {
      state = {
        chunkCount: 0,
        lastChunkAt: Date.now(),
        startedAt: Date.now(),
        lastIntervalMs: 0,
        strikes: 0,
      };
      streamReadState.set(reader, state);
    }
    state.chunkCount++;

    // 首 chunk 特殊处理：推理模型（GLM-Z1/DeepSeek-R1）首 token 可能 60-90s
    // chunkCount === 1 表示首次 read()（等待响应头/首 chunk），用更长超时
    const isFirstChunk = state.chunkCount === 1;
    const effectiveTimeoutMs = isFirstChunk
      ? Math.max(timeoutMs, 120_000) // 首 chunk 至少 120s
      : timeoutMs;
    // N-12：内部重试预算对齐调用方看门狗（见 `resolveStreamReadRetryBudget`）——
    // 否则 provider 的重试会活过 `streamMessageFlow` 的超时，变成孤儿重试 + 4 分钟白等。
    const effectiveRetries = resolveStreamReadRetryBudget(
      isFirstChunk,
      timeoutRetries
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    try {
      // 每次读取前的"等待"标记：排查挂起时可确认最后一次 read() 已发出但未返回
      logger.debug(`[${this.id}] 流式读取等待第 ${state.chunkCount} 块`, {
        chunkIndex: state.chunkCount,
        elapsedMs: Date.now() - state.startedAt,
        lastChunkAt: new Date(state.lastChunkAt).toISOString(),
        isFirstChunk,
        effectiveTimeoutMs,
      });

      // 每轮新建无数据超时计时器。关键：reader.read() 先返回（流活跃）或
      // reject（abort/读取异常）时都必须 clearTimeout —— 否则 timer 在到期后
      // 执行超时日志/重试，对已 settle 的 race 做无用 reject 并泄漏闭包状态（#2736）。
      const timeoutPromise = new Promise<never>((_, reject) => {
        const failAfterExhausted = () => {
          if (settled) return;
          state.strikes++;
          if (state.strikes > effectiveRetries) {
            // 连续超时达到阈值：取消流并报错（真挂起）
            const idleMs = Date.now() - state.lastChunkAt;
            // 场景分类：便于日志快速定位超时原因
            // - TTFB_TIMEOUT: 首 token 超时（推理模型思考长 / 服务端排队）
            // - INTER_CHUNK_TIMEOUT: chunk 间隔超时（网络抖动 / 服务端短暂停滞）
            // - STREAM_STALLED: 流停滞（可能服务端挂起 / 连接半关闭）
            const scenario = isFirstChunk
              ? 'TTFB_TIMEOUT'
              : state.lastIntervalMs > effectiveTimeoutMs
                ? 'INTER_CHUNK_TIMEOUT'
                : 'STREAM_STALLED';
            logger.warn(
              `[${this.id}] 流式读取超时（${effectiveTimeoutMs / 1000}s 无数据，已重试 ${effectiveRetries} 次）`,
              {
                timeoutMs: effectiveTimeoutMs,
                baseTimeoutMs: timeoutMs,
                isFirstChunk,
                idleMs,
                chunkCount: state.chunkCount,
                totalMs: Date.now() - state.startedAt,
                lastIntervalMs: state.lastIntervalMs,
                lastChunkAt: new Date(state.lastChunkAt).toISOString(),
                awaitingFirstChunk: isFirstChunk,
                scenario,
                strikes: state.strikes,
                // N-12：配置期望 vs 实际生效（对齐调用方看门狗后的上限）
                configuredRetries: timeoutRetries,
                effectiveRetries,
              }
            );
            reject(
              new Error(
                `${this.id} stream: ${effectiveTimeoutMs / 1000}s 无数据（重试 ${effectiveRetries} 次后仍无数据），连接可能挂起`
              )
            );
            return;
          }
          // 首次超时：仅告警并继续等待（网络抖动/慢响应可恢复），即自动重试
          logger.warn(
            `[${this.id}] 流式读取超时（第 ${state.strikes}/${effectiveRetries + 1} 次，继续等待 ${effectiveTimeoutMs / 1000}s）`,
            {
              timeoutMs: effectiveTimeoutMs,
              baseTimeoutMs: timeoutMs,
              isFirstChunk,
              strikes: state.strikes,
              timeoutRetries: effectiveRetries,
              configuredRetries: timeoutRetries,
              chunkCount: state.chunkCount,
              totalMs: Date.now() - state.startedAt,
              lastIntervalMs: state.lastIntervalMs,
              lastChunkAt: new Date(state.lastChunkAt).toISOString(),
              scenario: isFirstChunk
                ? 'TTFB_TIMEOUT_RETRY'
                : 'INTER_CHUNK_TIMEOUT_RETRY',
            }
          );
          timer = setTimeout(failAfterExhausted, effectiveTimeoutMs);
        };
        timer = setTimeout(failAfterExhausted, effectiveTimeoutMs);
      });
      // 双保险：极端时序下（clearTimeout 未生效）该 promise 的孤儿 rejection
      // 不应触发全局 unhandledRejection；实际错误仍由 race 正常传递
      timeoutPromise.catch(() => {});

      // KB-INTERRUPT-ORPHAN（2026-08-29）：孤儿 read() promise 防护——
      // race 超时/取消胜出后，仍 pending 的 reader.read() 会在 reader.cancel()/
      // releaseLock() 时以 AbortError/TimeoutError reject，且该 rejection 无人消费
      // （race 已 settle）→ 全局 unhandledRejection（实测 16:17 ERR_STREAM_RELEASE_LOCK、
      // 16:50 TimeoutError）。挂 noop catch 使其成为消费过的 promise，错误仍由 race 传递。
      const readPromise = reader.read();
      readPromise.catch(() => {});

      const result = (await Promise.race([
        readPromise,
        timeoutPromise,
      ])) as ReadableStreamReadResult<Uint8Array>;
      settled = true;
      clearTimeout(timer);

      if (result.done) {
        logger.debug(`[${this.id}] 流式读取结束`, {
          chunkCount: state.chunkCount,
          totalMs: Date.now() - state.startedAt,
          lastIntervalMs: state.lastIntervalMs,
        });
        streamReadState.delete(reader);
      } else {
        const now = Date.now();
        state.lastIntervalMs = now - state.lastChunkAt;
        state.lastChunkAt = now;
        state.strikes = 0; // 读到数据即重置超时重试计数
        logger.debug(`[${this.id}] 流式读取到块`, {
          chunkIndex: state.chunkCount,
          bytes: result.value?.length ?? 0,
          intervalMs: state.lastIntervalMs,
        });
      }
      return { done: result.done, value: result.value };
    } catch (err) {
      // #2736：abort/读取异常同样必须清理本轮的 timeout 计时器并阻止其回调，
      // 否则 90s/120s 后会误报「流式读取超时」并泄漏闭包状态。
      settled = true;
      clearTimeout(timer);
      // 挂起超时或读取异常：取消底层流后透出错误，交由上层 finally 释放会话锁
      try {
        // KB-INTERRUPT-ORPHAN 的另一半（2026-09-25，③ 外泄链路定位结论）：
        // `reader.cancel()` 返回 **Promise**，且流已被中止错误置错时，它会以**流的
        // stored error**（即原始 abort reason）**reject**；而**外层 try/catch 只捕获
        // 同步抛错、抓不到该 promise rejection**，又无人消费 ⇒ 全局 unhandledRejection
        // （实测：删除运行中会话 → abort → 22ms 后外泄，reason 为原始对象；见
        // `.trae/specs/system-abort-reason-hardening.md` §6.5）。
        // 故显式挂 noop catch —— 与上方 `timeoutPromise.catch` / `readPromise.catch`
        // 同一防护口径（预期中断不污染全局告警）。
        void reader.cancel().catch(() => {});
      } catch (cancelErr) {
        logger.warn(`[${this.id}] 流式读取取消失败`, {
          error:
            cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
        });
      }
      logger.warn(`[${this.id}] 流式读取异常`, {
        error: err instanceof Error ? err.message : String(err),
        chunkCount: state.chunkCount,
        totalMs: Date.now() - state.startedAt,
        lastIntervalMs: state.lastIntervalMs,
        lastChunkAt: new Date(state.lastChunkAt).toISOString(),
        isFirstChunk,
        scenario: isFirstChunk ? 'TTFB_FAILURE' : 'STREAM_FAILURE',
      });
      streamReadState.delete(reader);
      throw err;
    }
  }

  /**
   * 读取 SSE 流，按格式分发到具体解析器。
   *
   * @param response - fetch Response 对象（需 response.body 可读）
   * @param format - SSE 格式枚举
   * @param onEvent - 事件回调（text / tool_call / thinking / usage / done / error）
   * @param pendingToolCalls - 可选的 tool_calls 累积容器（由调用方创建，流结束后读取）
   */
  protected async readSSEStream(
    response: Response,
    format: SSEFormat,
    onEvent: (event: TransportStreamEvent) => void,
    pendingToolCalls?: Map<number, PendingToolCall>
  ): Promise<void> {
    if (!response.body) {
      const headerObj: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        headerObj[k] = v;
      });
      logger.warn(`[${this.id}] 流式响应体为空`, {
        status: response.status,
        statusText: response.statusText,
        headers: headerObj,
      });
      throw new AppError(
        `${this.id}: 响应体为空`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1002'
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const streamStartedAt = Date.now();
    let firstChunkAt: number | null = null;
    let chunkCount = 0;
    let totalBytes = 0;
    let textEventCount = 0;
    let toolCallEventCount = 0;
    let thinkingEventCount = 0;
    let usageEventCount = 0;
    let doneEventCount = 0;

    // 包装 onEvent：统计事件类型，便于排查"流式结束但未收到 done"等异常
    const wrappedOnEvent: typeof onEvent = (event) => {
      switch (event.type) {
        case 'text':
          textEventCount++;
          break;
        case 'tool_call':
          toolCallEventCount++;
          break;
        case 'thinking':
          thinkingEventCount++;
          break;
        case 'usage':
          usageEventCount++;
          break;
        case 'done':
          doneEventCount++;
          logger.info(`[${this.id}] 收到 done 事件`, {
            finishReason: event.response?.finishReason ?? null,
            model: event.response?.model ?? null,
            elapsedMs: Date.now() - streamStartedAt,
            chunkCount,
            textEventCount,
            toolCallEventCount,
            thinkingEventCount,
          });
          break;
        case 'error':
          logger.warn(`[${this.id}] 收到 error 事件`, {
            error: (event as { error?: string }).error ?? null,
            elapsedMs: Date.now() - streamStartedAt,
            chunkCount,
          });
          break;
      }
      onEvent(event);
    };

    // 排查流式挂起：记录流开始（id/format/无数据超时配置）
    logger.info(`[${this.id}] 流式读取开始`, {
      format,
      timeoutMs: 90_000, // readStreamChunkWithTimeout 默认无数据超时（首 chunk 自动 120s）
      firstChunkTimeoutMs: 120_000, // 首 chunk 超时（覆盖推理模型 TTFB）
      timeoutRetries: 2, // 重试次数（总等待上限 120+90+90=300s）
      responseStatus: response.status,
      contentLength: response.headers.get('content-length'),
    });

    try {
      while (true) {
        const { done, value } = await this.readStreamChunkWithTimeout(reader);
        if (done) break;

        // 首 chunk 到达：记录 TTFB（Time To First Byte）
        if (firstChunkAt === null) {
          firstChunkAt = Date.now();
          logger.info(`[${this.id}] 首 chunk 到达`, {
            ttfbMs: firstChunkAt - streamStartedAt,
            firstChunkBytes: value?.length ?? 0,
          });
        }
        chunkCount++;
        totalBytes += value?.length ?? 0;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;

          if (trimmed.startsWith('data: ')) {
            const data = trimmed.slice(6);
            if (data === '[DONE]') {
              logger.info(`[${this.id}] 收到 [DONE] 标记，流式结束`, {
                chunkCount,
                totalBytes,
                elapsedMs: Date.now() - streamStartedAt,
                doneEventCount,
                textEventCount,
                toolCallEventCount,
                thinkingEventCount,
              });
              return;
            }

            try {
              const json = JSON.parse(data);

              switch (format) {
                case SSEFormat.OPENAI:
                  this.parseOpenaiSSELine(
                    json,
                    wrappedOnEvent,
                    pendingToolCalls
                  );
                  break;
                case SSEFormat.ANTHROPIC:
                  this.parseAnthropicSSELine(
                    json,
                    wrappedOnEvent,
                    pendingToolCalls
                  );
                  break;
                case SSEFormat.GOOGLE:
                  this.parseGoogleSSELine(json, wrappedOnEvent);
                  break;
              }
            } catch (err) {
              // JSON 解析失败：记录 warn 便于排查损坏的 SSE 数据
              logger.warn(`[${this.id}] SSE JSON 解析失败，跳过该行`, {
                linePreview: trimmed.substring(0, 200),
                lineLength: trimmed.length,
                error: err instanceof Error ? err.message : String(err),
                chunkIndex: chunkCount,
              });
            }
          }
        }
      }
      // reader.read() 返回 done=true（流自然结束）但未收到 [DONE] 标记或 done 事件
      // 这是异常情况：可能是流被服务端中途关闭
      logger.info(`[${this.id}] 流式读取完成`, {
        totalMs: Date.now() - streamStartedAt,
        ttfbMs: firstChunkAt ? firstChunkAt - streamStartedAt : null,
        chunkCount,
        totalBytes,
        textEventCount,
        toolCallEventCount,
        thinkingEventCount,
        usageEventCount,
        doneEventCount,
        avgChunkBytes: chunkCount > 0 ? Math.round(totalBytes / chunkCount) : 0,
        endedByDoneMarker: doneEventCount > 0,
        // 若 doneEventCount=0 且 chunkCount>0，说明流结束但未收到 done 事件
        // 可能是服务端异常关闭或 SSE 格式不符合预期
        abnormalEnd: doneEventCount === 0 && chunkCount > 0,
      });
    } finally {
      logger.debug(`[${this.id}] 释放 reader 锁`, {
        chunkCount,
        totalMs: Date.now() - streamStartedAt,
      });
      reader.releaseLock();
    }
  }

  // ============================================================
  // OpenAI 格式 SSE 解析（含流式 tool_calls 累积）
  // ============================================================

  /**
   * 解析 OpenAI 格式的 SSE 数据行。
   *
   * 处理特性：
   * - delta.content → text 事件
   * - delta.reasoning_content → thinking 事件
   * - delta.tool_calls → 按 index 合并分片 + arguments 字符串拼接
   * - usage → usage 事件
   * - finish_reason === 'tool_calls' → tool_call 事件 + done 事件
   * - 其他 finish_reason → done 事件
   *
   * @param json - 解析后的 SSE JSON 对象
   * @param onEvent - 事件回调
   * @param pendingToolCalls - tool_calls 累积容器（来自 DeepSeek 的流式 tool_calls 方案）
   */
}
