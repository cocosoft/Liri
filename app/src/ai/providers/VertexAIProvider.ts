/**
 * Vertex AI Provider — Google Vertex AI API 适配
 *
 * 复用 GeminiTransport 处理消息转换和响应归一化，
 * 使用 Service Account（GOOGLE_APPLICATION_CREDENTIALS）认证，
 * 通过 OAuth2 JWT 断言获取访问令牌。
 */
import { createSign } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { getRuntimeConfig } from '@openliri/infra/config';
import { GOOGLE_API_BASE_URL, GOOGLE_OAUTH2_BASE_URL } from '@openliri/kernel';
import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
} from '../models/types';
import type { ProviderConfig, ProviderValidationResult } from './AIProvider';
import { BaseAIProvider, type BaseProviderOptions } from './BaseAIProvider';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  // 2026-09-25 §6.8：预期中断判据（已下沉到 error/，供 providers 这类低层直接使用）
  isAbortReason,
  markAsExpectedAbort,
} from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { GeminiTransport } from '../transports/GeminiTransport';
import { TransportProviderAdapter } from '../transports/TransportProviderAdapter';
import { ALL_MODEL_CONFIGS, getModelsByProvider } from '../models/ModelConfigs';

const logger = getLogger('ai:vertexAI');

const DEFAULT_REGION = 'us-central1';
const TOKEN_URI = `${GOOGLE_OAUTH2_BASE_URL}/token`;
const SCOPE = `${GOOGLE_API_BASE_URL}/auth/cloud-platform`;
const CACHE_MARGIN_MS = 5 * 60 * 1000;

interface ServiceAccountKey {
  type: string;
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  client_id: string;
  auth_uri: string;
  token_uri: string;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

export class VertexAIProvider extends BaseAIProvider {
  private projectId: string;
  private region: string;
  private defaultModel: string;
  private timeout: number;
  private cachedToken: CachedToken | null = null;
  private serviceAccount: ServiceAccountKey | null = null;
  private readonly adapter: TransportProviderAdapter;

  constructor(
    options: BaseProviderOptions,
    extraConfig?: Record<string, unknown>
  ) {
    super(options);
    const cfg = extraConfig || {};

    this.projectId = (cfg.projectId ||
      getRuntimeConfig<string>('ai.vertex.projectId') ||
      '') as string;
    this.region =
      (cfg.region as string) ||
      getRuntimeConfig<string>('ai.vertex.region') ||
      DEFAULT_REGION;
    this.defaultModel = (cfg.model ||
      getRuntimeConfig<string>('ai.vertex.model') ||
      '') as string;
    this.timeout =
      (cfg.timeout as number) ||
      parseInt(getRuntimeConfig<string>('ai.vertex.timeoutMs') || '120000', 10);
    this.adapter = new TransportProviderAdapter(new GeminiTransport());
  }

  async chat(
    messages: ChatMessage[],
    options?: {
      tools?: ToolDefinition[];
      model?: string;
      maxTokens?: number;
      temperature?: number;
      /** 外部取消信号（用户停止/会话切换），任一触发即中断请求 */
      signal?: AbortSignal;
    }
  ): Promise<ChatResponse> {
    // 耗时统计：委托 BaseAIProvider.measureChat（2026-08-16）
    return BaseAIProvider.measureChat(this.providerLabel, () =>
      this.chatInternal(messages, options)
    );
  }

  private async chatInternal(
    messages: ChatMessage[],
    options?: {
      tools?: ToolDefinition[];
      model?: string;
      maxTokens?: number;
      temperature?: number;
      signal?: AbortSignal;
    }
  ): Promise<ChatResponse> {
    const model =
      options?.model || this.defaultModel || (await this.resolveModel('chat'));
    const { systemPrompt } = this.adapter.splitMessages(messages);
    const token = await this.getAccessToken();

    const requestBody = this.adapter.buildRequest({
      model,
      messages,
      tools: options?.tools,
      systemPrompt,
      maxTokens: options?.maxTokens || 4096,
      temperature: options?.temperature,
    });

    const url = this.buildUrl(model, false);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestBody),
        // 外部取消信号与请求超时任一触发即中断（CS01：与 chatStream 一致）
        signal: options?.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(this.timeout)])
          : AbortSignal.timeout(this.timeout),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new AppError(
          `Vertex AI API error (${response.status}): ${errorBody}`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }

      const data = (await response.json()) as Record<string, unknown>;
      return this.adapter.toChatResponse(
        this.adapter.normalizeResponse(data),
        model
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      // 2026-09-25 §6.8：预期中止降噪（文案不变，仅 severity 降级 + 携带预期中断品牌）
      const expectedAbort = isAbortReason(error);
      const wrapped = new AppError(
        `Vertex AI chat failed: ${(error as Error).message}`,
        ErrorCategory.EXECUTION,
        expectedAbort ? ErrorSeverity.LOW : ErrorSeverity.HIGH,
        '1000'
      );
      throw expectedAbort ? markAsExpectedAbort(wrapped) : wrapped;
    }
  }

  async *chatStream(
    messages: ChatMessage[],
    options?: {
      tools?: ToolDefinition[];
      model?: string;
      maxTokens?: number;
      temperature?: number;
      /** 外部取消信号（用户停止/会话切换），任一触发即中断流式请求 */
      signal?: AbortSignal;
    }
  ): AsyncGenerator<string, ChatResponse, unknown> {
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
    options?: {
      tools?: ToolDefinition[];
      model?: string;
      maxTokens?: number;
      temperature?: number;
      signal?: AbortSignal;
    }
  ): AsyncGenerator<string, ChatResponse, unknown> {
    const model =
      options?.model || this.defaultModel || (await this.resolveModel('chat'));
    const { systemPrompt } = this.adapter.splitMessages(messages);
    const token = await this.getAccessToken();

    const requestBody = this.adapter.buildRequest({
      model,
      messages,
      tools: options?.tools,
      systemPrompt,
      maxTokens: options?.maxTokens || 4096,
      temperature: options?.temperature,
      stream: true,
    });

    const url = this.buildUrl(model, true);

    try {
      // 使用带连接重试的 fetch，应对 Provider API 网关偶发断连
      const response = await BaseAIProvider.fetchWithConnectionRetry(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestBody),
        // 外部取消信号（用户停止/会话切换）与请求超时任一触发即中断（CS01：与其他 Provider 一致）
        signal: options?.signal
          ? AbortSignal.any([
              options.signal,
              AbortSignal.timeout(this.timeout * 1.5),
            ])
          : AbortSignal.timeout(this.timeout * 1.5),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new AppError(
          `Vertex AI stream error (${response.status}): ${errorBody}`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new AppError(
          'Vertex AI stream: no response body',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await this.readStreamChunkWithTimeout(reader);
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;

          const jsonStr = trimmed.slice(6);
          try {
            const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
            const candidate = (
              parsed.candidates as Record<string, unknown>[]
            )?.[0];
            const content = candidate?.content as
              | Record<string, unknown>
              | undefined;
            const parts = content?.parts as
              | Record<string, unknown>[]
              | undefined;
            const text = parts?.map((p) => p.text as string).join('') ?? '';
            if (text) {
              yield text;
            }
          } catch (err) {
            // skip malformed SSE lines
          }
        }
      }

      return {
        content: '',
        model,
        stop_reason: 'stop',
      };
    } catch (error) {
      if (error instanceof AppError) throw error;
      // 2026-09-25 §6.8：预期中止降噪（文案不变，仅 severity 降级 + 携带预期中断品牌）
      const expectedAbort = isAbortReason(error);
      const wrapped = new AppError(
        `Vertex AI stream error: ${(error as Error).message}`,
        ErrorCategory.EXECUTION,
        expectedAbort ? ErrorSeverity.LOW : ErrorSeverity.HIGH,
        '1000'
      );
      throw expectedAbort ? markAsExpectedAbort(wrapped) : wrapped;
    }
  }

  async listModels(): Promise<string[]> {
    const supportedModels = getModelsByProvider('vertex').map(
      (key) => ALL_MODEL_CONFIGS[key].vertex
    );
    try {
      const token = await this.getAccessToken();
      const url = `https://${this.region}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.region}/publishers/google/models?pageSize=100`;

      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) return supportedModels;

      const data = (await response.json()) as {
        models?: { name: string }[];
      };
      return (
        data.models
          ?.map((m) => m.name.split('/').pop() || '')
          .filter((name) => name.includes('gemini')) ?? supportedModels
      );
    } catch (err) {
      return supportedModels;
    }
  }

  override validateConfig(config: ProviderConfig): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    const credPath = getRuntimeConfig<string>('ai.vertex.credentialsPath');
    if (!config.projectId && !getRuntimeConfig<string>('ai.vertex.projectId')) {
      errors.push(
        'Project ID is required (config.projectId or GOOGLE_PROJECT_ID)'
      );
    }

    if (!credPath || !existsSync(credPath)) {
      errors.push(
        'Service account key file not found. Set GOOGLE_APPLICATION_CREDENTIALS to a valid path'
      );
    }

    const supportedModels = getModelsByProvider('vertex').map(
      (key) => ALL_MODEL_CONFIGS[key].vertex
    );
    if (config.model && !supportedModels.includes(config.model as string)) {
      warnings.push(
        `Unknown model: ${config.model}. Supported: ${supportedModels.join(', ')}`
      );
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  private buildUrl(model: string, stream: boolean): string {
    const base = `https://${this.region}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.region}/publishers/google/models/${model}`;
    return stream
      ? `${base}:streamGenerateContent?alt=sse`
      : `${base}:generateContent`;
  }

  private async getAccessToken(): Promise<string> {
    if (
      this.cachedToken &&
      Date.now() < this.cachedToken.expiresAt - CACHE_MARGIN_MS
    ) {
      return this.cachedToken.token;
    }

    const token = await this.requestAccessToken();
    return token;
  }

  private async requestAccessToken(): Promise<string> {
    const key = this.loadServiceAccount();
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + 3600;

    const jwtHeader = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT' })
    ).toString('base64url');

    const jwtClaim = Buffer.from(
      JSON.stringify({
        iss: key.client_email,
        scope: SCOPE,
        aud: TOKEN_URI,
        exp: expiry,
        iat: now,
      })
    ).toString('base64url');

    const signatureInput = `${jwtHeader}.${jwtClaim}`;

    const signer = createSign('RSA-SHA256');
    signer.update(signatureInput);
    signer.end();

    const signature = signer.sign(key.private_key, 'base64url');

    const assertion = `${signatureInput}.${signature}`;

    const tokenResponse = await fetch(TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!tokenResponse.ok) {
      const errorBody = await tokenResponse.text();
      throw new AppError(
        `Vertex AI auth failed (${tokenResponse.status}): ${errorBody}`,
        ErrorCategory.API,
        ErrorSeverity.HIGH,
        '1002'
      );
    }

    const data = (await tokenResponse.json()) as {
      access_token: string;
      expires_in: number;
    };

    this.cachedToken = {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    };

    logger.info('Vertex AI access token obtained', {
      expiresIn: data.expires_in,
    });

    return data.access_token;
  }

  private loadServiceAccount(): ServiceAccountKey {
    if (this.serviceAccount) return this.serviceAccount;

    const credPath = getRuntimeConfig<string>('ai.vertex.credentialsPath');
    if (!credPath) {
      throw new AppError(
        'GOOGLE_APPLICATION_CREDENTIALS environment variable is not set',
        ErrorCategory.CONFIGURATION,
        ErrorSeverity.HIGH,
        '1002'
      );
    }

    try {
      const content = readFileSync(credPath, 'utf-8');
      const key = JSON.parse(content) as ServiceAccountKey;

      if (key.type !== 'service_account') {
        throw new AppError(
          `Invalid key type: ${key.type}. Expected: service_account`,
          ErrorCategory.CONFIGURATION,
          ErrorSeverity.HIGH,
          '1002'
        );
      }

      if (!this.projectId) {
        this.projectId = key.project_id;
      }

      this.serviceAccount = key;
      return key;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        `Failed to load service account key: ${(error as Error).message}`,
        ErrorCategory.CONFIGURATION,
        ErrorSeverity.HIGH,
        '1002'
      );
    }
  }
}
