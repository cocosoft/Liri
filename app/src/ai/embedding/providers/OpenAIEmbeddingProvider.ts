/**
 * OpenAI 嵌入模型实现
 * 支持 text-embedding-3-small / text-embedding-3-large / text-embedding-ada-002
 */

import {
  EmbeddingBase,
  EmbeddingOptions,
  EmbeddingResult,
} from '../EmbeddingBase';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';
import { OPENAI_API_V1_BASE_URL } from '@openliri/kernel';
import {
  clearMemoryDegradation,
  recordMemoryDegradation,
} from '@openliri/infra/memory';

const logger = getLogger('ai:embedding:providers:OpenAIEmbeddingProvider');

/** #2890：凭证 401 冷却，避免每轮重复打失败的 Embedding 请求 */
let embeddingAuthFailureUntil = 0;
let embeddingAuthFailureMessage = '';

/**
 * OpenAI 嵌入模型配置
 */
export interface OpenAIEmbeddingConfig {
  /** API 密钥（默认从环境变量读取） */
  apiKey?: string;
  /** API 基础 URL */
  baseURL?: string;
  /** 模型名称 */
  model?: string;
  /** 向量维度 */
  dimensions?: number;
}

const OPENAI_EMBEDDING_BASE_URL = OPENAI_API_V1_BASE_URL;

/**
 * OpenAI 嵌入提供者
 * 支持 text-embedding-3-small (256~1536维) 和 text-embedding-3-large (256~3072维)
 */
export class OpenAIEmbeddingProvider extends EmbeddingBase {
  readonly modelName: string;

  readonly dimensions: number;

  private readonly apiKey: string;

  private readonly baseURL: string;

  constructor(config: OpenAIEmbeddingConfig = {}) {
    super();
    this.apiKey =
      config.apiKey || getRuntimeConfig<string>('ai.openai.apiKey') || '';
    this.modelName = config.model || 'text-embedding-3-small';
    this.dimensions = config.dimensions || 1536;
    this.baseURL =
      config.baseURL ||
      configManager.env('OPENAI_BASE_URL') ||
      OPENAI_EMBEDDING_BASE_URL;
  }

  /**
   * 将文本转换为向量
   */
  async embed(
    texts: string[],
    options?: EmbeddingOptions
  ): Promise<EmbeddingResult> {
    // #2890：401 凭证失败冷却期内直接快速失败，并保留降级事实
    if (Date.now() < embeddingAuthFailureUntil) {
      throw new Error(embeddingAuthFailureMessage);
    }
    const model = options?.model || this.modelName;
    const dimensions = options?.dimensions || this.dimensions;

    const body: Record<string, unknown> = {
      model,
      input: texts,
    };

    // text-embedding-3 系列支持 dimensions 参数
    if (model.startsWith('text-embedding-3')) {
      body.dimensions = dimensions;
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseURL}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('OpenAI Embedding 请求失败（网络/连接错误）', {
        baseURL: this.baseURL,
        model,
        error: msg,
      });
      throw new Error(`OpenAI Embedding 请求失败: ${msg}`);
    }

    if (!response.ok) {
      const error = await response.text();
      const message = `OpenAI Embedding API 错误 (${response.status}): ${error}`;
      logger.error('OpenAI Embedding API 错误', {
        status: response.status,
        baseURL: this.baseURL,
        model,
        response: error.slice(0, 500),
      });
      if (response.status === 401 || response.status === 403) {
        embeddingAuthFailureUntil = Date.now() + 60_000;
        embeddingAuthFailureMessage = message;
        recordMemoryDegradation('embedding', message);
      }
      throw new Error(message);
    }

    const data = (await response.json()) as {
      data: Array<{ embedding: number[]; index: number }>;
      usage: { prompt_tokens: number; total_tokens: number };
      model: string;
    };

    // #2890：成功请求清除 401 冷却与降级状态
    embeddingAuthFailureUntil = 0;
    embeddingAuthFailureMessage = '';
    clearMemoryDegradation('embedding');
    // 按输入顺序排列结果
    const sorted = data.data.sort((a, b) => a.index - b.index);

    return {
      embeddings: sorted.map((item) => item.embedding),
      model: data.model,
      usage: {
        promptTokens: data.usage.prompt_tokens,
        totalTokens: data.usage.total_tokens,
      },
    };
  }

  /**
   * 检查模型是否可用（需要 API 密钥）
   */
  override async isAvailable(): Promise<boolean> {
    return this.apiKey.length > 0;
  }
}
