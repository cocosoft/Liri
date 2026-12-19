/**
 * AI Provider 契约（infra 层，2026-12-10，S3 期 2）
 *
 * 从 `app/src/ai/providers/AIProvider.ts` **下沉**：`packages/*` 需要 provider 的
 * 类型面（如 `AIProvider` / `ChatOptions`）来调用注入的 AI 运行时端口，而不 import app/src
 * （R00-001 / package-independence）。app 侧原文件原样再导出，既有导入面不变。
 *
 * 边界取舍：`setToolRegistry` / `setToolExecutor` 的入参在本契约内为 `unknown`
 * （工具注册表/执行器属 app 装配面）；实现侧可用更具体的类型（方法参数双变）。
 */
import type {
  ChatMessage,
  ChatResponse,
  RerankRequest,
  RerankResult,
  ToolDefinition,
} from './types';
import type { ThinkingConfig } from './thinking';
import type {
  ImageGenerationParams,
  ImageGenerationResult,
  ProviderCapabilities,
  VideoGenerationParams,
  VideoGenerationResult,
  VisionAnalysisParams,
  VisionAnalysisResult,
} from './generation';

export interface ProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  [key: string]: unknown;
}

/** 工具结果图片省略/回落通知（2026-12-19，P1-3；供会话层落 context/image-offload 事件） */
export interface ImageOffloadNotice {
  protocol: string;
  resolvedModel?: string;
  attached: number;
  omitted: Array<{ path: string; reason: string }>;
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
  /** 工具结果图片被省略/回落时的上报钩子（缺省不回报） */
  onImageOffload?: (notice: ImageOffloadNotice) => void;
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

  setToolRegistry?(registry: unknown): void;

  setToolExecutor?(executor: unknown): void;

  supportsThinking?(model: string): boolean;

  /** 图像生成（可选实现） */
  generateImage?(params: ImageGenerationParams): Promise<ImageGenerationResult>;

  /** 视频生成（可选实现） */
  generateVideo?(params: VideoGenerationParams): Promise<VideoGenerationResult>;

  /** 视觉分析（可选实现） */
  analyzeImage?(params: VisionAnalysisParams): Promise<VisionAnalysisResult>;

  /** 重排序（可选实现）；调用方需先经路由端口解析模型并取 provider */
  rerank?(request: RerankRequest): Promise<RerankResult>;
}
