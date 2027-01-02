/**
 * Anthropic (Claude) 提供商
 * 使用 Messages API + fetch，取代 @anthropic-ai/sdk
 */
import type {
  ChatMessage,
  ChatResponse,
  LLMConfig,
  ParsedToolCall,
} from '../models/types';
import type {
  ProviderConfig,
  ProviderValidationResult,
  ChatOptions,
  ThinkingProviderChunk,
  VisionAnalysisParams,
  VisionAnalysisResult,
} from './AIProvider';
import { BaseAIProvider, type BaseProviderOptions } from './BaseAIProvider';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  // 2026-09-25 §6.8：预期中断判据（已下沉到 error/）
  isAbortReason,
  markAsExpectedAbort,
} from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { getRuntimeConfig } from '@openliri/infra/config';
import { MessagesApiTransport } from '../transports/AnthropicMessagesTransport';
import { TransportProviderAdapter } from '../transports/TransportProviderAdapter';
import { ALL_MODEL_CONFIGS, getModelsByProvider } from '../models/ModelConfigs';
import { ANTHROPIC_API_BASE_URL } from '@openliri/kernel';
import {
  collectPendingToolCalls,
  type PendingToolCall,
} from './streamToolCalls';
import {
  prepareToolResultImagesForRequest,
  hasProviderVisibleImages,
  stripMultimodalImagesForRetry,
} from '../toolResultImages';
import {
  isImageInputRejection,
  isImageRejectionError,
} from './providerCircuitBreaker';

const logger = getLogger('ai:anthropic');

/** 流式事件解析的累积状态 */
type AnthropicStreamState = {
  fullContent: string;
  /** 流式 tool_use 累积（按 index 合并分片） */
  pendingToolCalls: Map<number, PendingToolCall>;
  stopReason: 'stop' | 'tool_calls' | 'max_tokens';
  toolCalls: ParsedToolCall[];
  lastUsage: ChatResponse['usage'] | undefined;
};

const BETA_HEADERS = {
  STRUCTURED_OUTPUTS: 'structured-outputs-2024-08-01',
} as const;
// N-55（2026-09-24）：原 `PROMPT_CACHING: 'prompt-caching-2024-07-24'` 属**过时残留**——
// 全仓零使用点（该 beta 头从未被发送），且其取值与官方 beta 头名（`prompt-caching-2024-07-31`）也不符。
// 依据官方：prompt caching 自 **2024-12-17 起 Generally Available**，现行文档的启用方式只用
// `cache_control`（自动或显式断点）、**不再需要 `anthropic-beta` 头** ⇒ 移除该常量，
// 避免后人误以为"没发这个头所以缓存没生效"。

export class AnthropicProvider extends BaseAIProvider {
  private config: LLMConfig;

  constructor(
    options: BaseProviderOptions,
    _extraConfig?: Record<string, unknown>
  ) {
    super(options, _extraConfig);

    const apiKey = this.resolveApiKey() || '';
    const baseUrl = (this.resolveBaseUrl() || ANTHROPIC_API_BASE_URL).replace(
      /\/+$/,
      ''
    );

    this.config = {
      apiKey,
      baseUrl,
      model: options.defaultModel || '',
      maxTokens: 4096,
      temperature: 1.0,
    };

    if (!this.transport) {
      this.transport = new TransportProviderAdapter(new MessagesApiTransport());
    }
  }

  /**
   * 判断指定模型是否支持 thinking。
   */
  override supportsThinking(model: string): boolean {
    return (
      model.includes('claude-sonnet-4') ||
      model.includes('opus-4') ||
      model.includes('haiku-4')
    );
  }

  /**
   * 判断指定模型是否支持结构化输出。
   */
  override supportsStructuredOutputs(model: string): boolean {
    return model.includes('claude-sonnet-4') || model.includes('opus-4');
  }

  async listModels(): Promise<string[]> {
    return getModelsByProvider('firstParty').map(
      (key) => ALL_MODEL_CONFIGS[key].firstParty
    );
  }

  override validateConfig(config: ProviderConfig): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!config.apiKey && !getRuntimeConfig<string>('ai.anthropic.apiKey')) {
      errors.push('API key is required (config.apiKey or ANTHROPIC_API_KEY)');
    }

    const supportedModels = getModelsByProvider('firstParty').map(
      (key) => ALL_MODEL_CONFIGS[key].firstParty
    );
    if (config.model && !supportedModels.includes(config.model)) {
      warnings.push(
        `Unknown model: ${config.model}. Supported: ${supportedModels.join(', ')}`
      );
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  async chat(
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse> {
    // 耗时统计：委托 BaseAIProvider.measureChat（2026-08-16）
    return BaseAIProvider.measureChat(this.providerLabel, async () => {
      const model =
        options?.model ||
        this.config.model ||
        (await this.resolveModel('chat'));

      // 2026-12-26（Phase 11）：provider 拒绝图片输入时强制 offload 工具结果图片后单次重试。
      let lastError: unknown;
      for (let imageAttempt = 0; imageAttempt < 2; imageAttempt++) {
        const forceOffloadAll = imageAttempt === 1;
        const attemptMessages = forceOffloadAll
          ? stripMultimodalImagesForRetry(messages, {
              protocol: 'anthropic',
              model,
              onImageOffload: options?.onImageOffload,
            })
          : messages;
        // T-11 Phase B1：工具结果图片按能力门转图片块（不支持/无图片 ⇒ 原样/文本回落）
        const preparedMessages = await prepareToolResultImagesForRequest(
          attemptMessages,
          model,
          {
            protocol: 'anthropic',
            onImageOffload: options?.onImageOffload,
            forceOffloadAll,
          }
        );
        try {
          return await this.withRetry(async () => {
            return this.sendRequest(model, preparedMessages, options);
          });
        } catch (err) {
          if (
            imageAttempt === 0 &&
            hasProviderVisibleImages(messages) &&
            isImageRejectionError(err)
          ) {
            logger.warn(
              'AnthropicProvider: provider 拒绝图片输入，offload 工具结果图片后重试一次',
              {
                providerId: this.id,
              }
            );
            lastError = err;
            continue;
          }
          throw err;
        }
      }
      throw (
        lastError ??
        new AppError(
          'Anthropic chat failed: image offload retry exhausted',
          ErrorCategory.API,
          ErrorSeverity.HIGH,
          'API_ERROR'
        )
      );
    });
  }

  async *chatStream(
    messages: ChatMessage[],
    options?: ChatOptions
  ): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse, unknown> {
    // 流式耗时统计：委托 BaseAIProvider.wrapChatStreamMeasure（2026-08-16）
    return yield* BaseAIProvider.wrapChatStreamMeasure(
      this.providerLabel,
      // P1-1：传工厂，首包前连接重置时可重建一条流重试一次
      () => this.chatStreamInternal(messages, options),
      1,
      options?.signal
    );
  }

  private async *chatStreamInternal(
    messages: ChatMessage[],
    options?: ChatOptions
  ): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse, unknown> {
    const model =
      options?.model || this.config.model || (await this.resolveModel('chat'));
    const apiKey = this.resolveApiKey() || this.config.apiKey || '';
    const baseUrl = (this.resolveBaseUrl() || ANTHROPIC_API_BASE_URL).replace(
      /\/+$/,
      ''
    );

    try {
      let response: Response | undefined;
      for (let imageAttempt = 0; imageAttempt < 2; imageAttempt++) {
        // T-11 Phase B1：工具结果图片按能力门转图片块（不支持/无图片 ⇒ 原样/文本回落）；
        // Phase 11/14：provider 拒绝图片输入后强制 offload 全部输入图片并重试一次。
        const forceOffloadAll = imageAttempt === 1;
        const attemptMessages = forceOffloadAll
          ? stripMultimodalImagesForRetry(messages, {
              protocol: 'anthropic',
              model,
              onImageOffload: options?.onImageOffload,
            })
          : messages;
        const preparedMessages = await prepareToolResultImagesForRequest(
          attemptMessages,
          model,
          {
            protocol: 'anthropic',
            onImageOffload: options?.onImageOffload,
            forceOffloadAll,
          }
        );
        const { systemPrompt } =
          this.transport!.splitMessages(preparedMessages);
        const requestBody = this.transport!.buildRequest({
          model,
          messages: preparedMessages,
          tools: options?.tools,
          systemPrompt,
          maxTokens: options?.maxTokens || 4096,
          temperature: options?.temperature,
          // 2026-10-23（`/effort` 第二步）：思考配置 → messages API 的 thinking.budget_tokens
          thinking: options?.thinking,
          stream: true,
        });

        // 使用带连接重试的 fetch，应对 Provider API 网关偶发断连
        const attemptResponse = await BaseAIProvider.fetchWithConnectionRetry(
          `${baseUrl}/v1/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(requestBody),
            // 外部取消信号（用户停止/会话切换）与请求超时任一触发即中断（CS01：与 OpenAIProvider 一致）
            signal: options?.signal
              ? AbortSignal.any([options.signal, AbortSignal.timeout(180000)])
              : AbortSignal.timeout(180000),
          }
        );

        if (!attemptResponse.ok) {
          const errorBody = await attemptResponse.text();
          if (
            imageAttempt === 0 &&
            hasProviderVisibleImages(messages) &&
            isImageInputRejection(attemptResponse.status, errorBody)
          ) {
            logger.warn(
              'AnthropicProvider.stream: provider 拒绝图片输入，offload 工具结果图片后重试一次',
              {
                providerId: this.id,
                status: attemptResponse.status,
                errorBody: errorBody.slice(0, 300),
              }
            );
            continue;
          }
          throw new AppError(
            `Anthropic API error: ${attemptResponse.status} ${attemptResponse.statusText}${errorBody ? `: ${errorBody}` : ''}`,
            ErrorCategory.API,
            ErrorSeverity.HIGH,
            'API_ERROR',
            {
              status: attemptResponse.status,
              statusText: attemptResponse.statusText,
              imageRejected: isImageInputRejection(
                attemptResponse.status,
                errorBody
              ),
            }
          );
        }
        response = attemptResponse;
        break;
      }
      if (!response) {
        throw new AppError(
          'Anthropic stream: image offload retry exhausted',
          ErrorCategory.API,
          ErrorSeverity.HIGH,
          'API_ERROR'
        );
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new AppError(
          'Anthropic stream: no response body',
          ErrorCategory.API,
          ErrorSeverity.HIGH,
          'API_ERROR'
        );
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = '';
      const state: AnthropicStreamState = {
        fullContent: '',
        pendingToolCalls: new Map(),
        stopReason: 'stop',
        toolCalls: [],
        lastUsage: undefined,
      };

      try {
        while (true) {
          const { done, value } = await this.readStreamChunkWithTimeout(reader);
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (line.startsWith('event: ')) {
              currentEvent = line.slice(7).trim();
            } else if (line.startsWith('data: ')) {
              const data = line.slice(6).trim();
              if (!data) continue;

              try {
                const emitted = AnthropicProvider.applyStreamEvent(data, state);
                if (emitted.text) {
                  yield emitted.text;
                }
                if (emitted.thinking) {
                  yield { type: 'thinking', content: emitted.thinking };
                }
              } catch (err) {
                // JSON 解析失败，跳过该行
              }
            }
          }
        }

        return {
          content: state.fullContent,
          stop_reason: state.stopReason,
          tool_calls: state.toolCalls.length > 0 ? state.toolCalls : undefined,
          usage: state.lastUsage || {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        };
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      // 2026-09-25 §6.8：预期中止降噪（文案不变，仅 severity 降级 + 携带预期中断品牌）
      const expectedAbort = isAbortReason(error);
      const wrapped = new AppError(
        `Anthropic stream failed: ${(error as Error).message}`,
        ErrorCategory.API,
        expectedAbort ? ErrorSeverity.LOW : ErrorSeverity.HIGH,
        'API_ERROR'
      );
      throw expectedAbort ? markAsExpectedAbort(wrapped) : wrapped;
    }
  }

  /**
   * 处理一条 `data: ` 事件载荷：按事件类型累积正文 / 思考 / tool_use 分片 / 停止原因 / 用量。
   * 需要 yield 的增量以返回值交给调用方（生成器内统一 yield，便于特征化测试）。
   */
  private static applyStreamEvent(
    data: string,
    state: AnthropicStreamState
  ): { text?: string; thinking?: string } {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    const type = parsed.type as string;

    switch (type) {
      case 'content_block_start': {
        const contentBlock = (parsed.content_block || {}) as Record<
          string,
          unknown
        >;
        if (contentBlock.type === 'tool_use') {
          const idx = (parsed.index as number) || 0;
          state.pendingToolCalls.set(idx, {
            id: (contentBlock.id as string) || '',
            name: (contentBlock.name as string) || '',
            arguments: '',
          });
        }
        break;
      }

      case 'content_block_delta': {
        const delta = (parsed.delta || {}) as Record<string, unknown>;
        const deltaType = delta.type as string | undefined;

        if (deltaType === 'text_delta' && delta.text) {
          const text = delta.text as string;
          state.fullContent += text;
          return { text };
        } else if (deltaType === 'thinking_delta' && delta.thinking) {
          return { thinking: delta.thinking as string };
        } else if (deltaType === 'input_json_delta' && delta.partial_json) {
          // Anthropic tool_use 参数累积
          const idx = (parsed.index as number) || 0;
          const pending = state.pendingToolCalls.get(idx);
          if (pending) {
            pending.arguments += delta.partial_json as string;
          }
        }
        break;
      }

      case 'message_delta': {
        const delta = (parsed.delta || {}) as Record<string, unknown>;
        const msgStopReason = delta.stop_reason as string | undefined;

        // tool_use 停止 → 组装 tool_calls
        if (msgStopReason === 'tool_use' && state.pendingToolCalls.size > 0) {
          state.stopReason = 'tool_calls';
          state.toolCalls = collectPendingToolCalls(state.pendingToolCalls);
        } else if (msgStopReason === 'max_tokens') {
          state.stopReason = 'max_tokens';
        }

        // 用量
        const usage = parsed.usage as Record<string, number> | undefined;
        if (usage) {
          state.lastUsage = {
            prompt_tokens: usage.input_tokens || 0,
            completion_tokens: usage.output_tokens || 0,
            total_tokens:
              (usage.input_tokens || 0) + (usage.output_tokens || 0),
            cache_read_input_tokens: usage.cache_read_input_tokens || 0,
            cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
          };
        }
        break;
      }

      case 'message_stop':
        // 流结束标记，无需额外处理
        break;
    }

    return {};
  }

  /**
   * 视觉分析（Anthropic Messages API）
   */
  async analyzeImage(
    params: VisionAnalysisParams
  ): Promise<VisionAnalysisResult> {
    const startTime = Date.now();
    const model = params.model;

    const base64 = params.imageBuffer.toString('base64');
    const baseUrl = (this.resolveBaseUrl() || ANTHROPIC_API_BASE_URL).replace(
      /\/+$/,
      ''
    );
    const apiKey = this.resolveApiKey() || this.config.apiKey || '';

    const requestBody = {
      model,
      max_tokens: params.maxTokens ?? 4096,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: params.mimeType,
                data: base64,
              },
            },
            {
              type: 'text',
              text: params.prompt || '请详细描述这张图片的内容。',
            },
          ],
        },
      ],
    };

    try {
      const response = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(120000),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        return {
          success: false,
          description: '',
          error: `Anthropic Vision error (${response.status}): ${errorBody}`,
          durationMs: Date.now() - startTime,
        };
      }

      const data = (await response.json()) as Record<string, unknown>;
      const content = (data.content as Array<Record<string, unknown>>) || [];
      const textBlocks = content.filter((c) => c.type === 'text');
      const description = textBlocks
        .map((c) => (c.text as string) || '')
        .join('\n');

      return {
        success: true,
        description,
        model,
        durationMs: Date.now() - startTime,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        description: '',
        error: `Anthropic Vision request failed: ${errMsg}`,
        durationMs: Date.now() - startTime,
      };
    }
  }

  /**
   * 构建 Anthropic Messages API 的通用请求头。
   */
  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.resolveApiKey() || this.config.apiKey || '',
      'anthropic-version': '2023-06-01',
    };

    if (
      this.config.model?.includes('claude-sonnet-4') ||
      this.config.model?.includes('opus-4')
    ) {
      headers['anthropic-beta'] = BETA_HEADERS.STRUCTURED_OUTPUTS;
    }

    return headers;
  }

  /**
   * 发送非流式请求。
   */
  private async sendRequest(
    model: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse> {
    const baseUrl = (this.resolveBaseUrl() || ANTHROPIC_API_BASE_URL).replace(
      /\/+$/,
      ''
    );
    const { systemPrompt } = this.transport!.splitMessages(messages);

    const requestBody = this.transport!.buildRequest({
      model,
      messages,
      tools: options?.tools,
      systemPrompt,
      maxTokens: options?.maxTokens || 4096,
      temperature: options?.temperature,
      // 2026-10-23（`/effort` 第二步）：思考配置 → messages API 的 thinking.budget_tokens
      thinking: options?.thinking,
    });

    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(requestBody),
      // 外部取消信号与请求超时任一触发即中断（CS01：与 chatStream 一致）
      signal: options?.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(180000)])
        : AbortSignal.timeout(180000),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new AppError(
        `Anthropic API error: ${response.status} ${response.statusText}${errorBody ? `: ${errorBody}` : ''}`,
        ErrorCategory.API,
        ErrorSeverity.HIGH,
        'API_ERROR',
        {
          status: response.status,
          statusText: response.statusText,
          body: errorBody,
          imageRejected: isImageInputRejection(response.status, errorBody),
        }
      );
    }

    const data = (await response.json()) as Record<string, unknown>;
    return this.transport!.toChatResponse(
      this.transport!.normalizeResponse(data),
      model
    );
  }
}
