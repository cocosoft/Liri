import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
} from '../models/types';
import type { ThinkingConfig } from '../clients/thinking';
import type { IToolExecutor, ToolRegistry } from '../interfaces/ToolExecutor';
import type {
  ImageGenerationParams,
  ImageGenerationResult,
  ProviderCapabilities,
  RerankRequest,
  RerankResult,
  VideoGenerationParams,
  VideoGenerationResult,
  VisionAnalysisParams,
  VisionAnalysisResult,
} from '@openliri/infra/utils/aiContract';

/**
 * 图像 / 视频 / 视觉 / 能力声明契约已于 2026-12-10 下沉
 * `@openliri/infra/utils/aiContract`（S3 期 1：provider 业务包不再 import app）。
 * 此处原样再导出，既有导入面不变。
 */
export type {
  ImageData,
  ImageGenerationParams,
  ImageGenerationResult,
  ProviderCapabilities,
  VideoGenerationParams,
  VideoGenerationResult,
  VisionAnalysisParams,
  VisionAnalysisResult,
} from '@openliri/infra/utils/aiContract';

export interface ProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  [key: string]: unknown;
}

export interface ChatOptions {
  tools?: ToolDefinition[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
  top_p?: number;
  thinking?: ThinkingConfig;
  /** AbortSignal 用于取消进行中的 LLM 请求 */
  signal?: AbortSignal;
}

export interface ProviderValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface ThinkingProviderChunk {
  type: 'thinking';
  content: string;
}

export interface AIProvider {
  readonly id: string;
  readonly displayName: string;

  /** Provider 能力声明（图像/视频/视觉等） */
  readonly capabilities?: ProviderCapabilities;

  chat(messages: ChatMessage[], options?: ChatOptions): Promise<ChatResponse>;

  chatStream(
    messages: ChatMessage[],
    options?: ChatOptions
  ): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse, unknown>;

  listModels(): Promise<string[]>;

  validateConfig(config: ProviderConfig): ProviderValidationResult;

  setApiKey?(key: string): void;

  setToolRegistry?(registry: ToolRegistry | null): void;

  setToolExecutor?(executor: IToolExecutor | null): void;

  supportsThinking?(model: string): boolean;

  /** 图像生成（可选实现） */
  generateImage?(params: ImageGenerationParams): Promise<ImageGenerationResult>;

  /** 视频生成（可选实现） */
  generateVideo?(params: VideoGenerationParams): Promise<VideoGenerationResult>;

  /** 视觉分析（可选实现） */
  analyzeImage?(params: VisionAnalysisParams): Promise<VisionAnalysisResult>;

  /** 重排序（可选实现）
   *
   * 调用方需通过 modelRouter.resolve('reranking') 获取用户配置的模型，
   * 再通过 providerRegistry.getByModel() 获取 Provider 后调用此方法。
   *
   * 采用 OpenAI / Cohere 兼容的 rerank API 格式：
   *   POST {baseUrl}/v1/rerank
   *   { model, query, documents, top_n, return_documents }
   */
  rerank?(request: RerankRequest): Promise<RerankResult>;
}

/**
 * 重排序契约（`RerankRequest` / `RerankResult`）已于 2026-12-08 下沉至
 * `@openliri/infra/utils/aiContract`；此处原样再导出，既有导入面不变。
 */
export type {
  RerankRequest,
  RerankResult,
} from '@openliri/infra/utils/aiContract';
