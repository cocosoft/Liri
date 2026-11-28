// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
import { readFileSync } from 'node:fs';

/**
 * AI模型类型 — 字符串别名
 *
 * 此前为硬编码枚举（CLAUDE_3_* / GPT_3_5_TURBO / GPT_4 / GPT_4_TURBO），
 * 已删除。模型名现在完全由 DB model_registry 定义，代码中不硬编码具体名称。
 */
export type AIModelType = string;

/**
 * API 供应商列表 — 唯一事实来源
 * APIProvider 类型由此推导
 */
export const API_PROVIDER_KEYS = [
  'firstParty',
  'bedrock',
  'vertex',
  'azure',
  'openai',
  'deepseek',
  'google',
  'grok',
  'moonshot',
  'ollama',
] as const;

export type APIProvider = (typeof API_PROVIDER_KEYS)[number];

/** 模型键类型 */
export type ModelKey = string;

/**
 * 模型配置接口（运行时内存缓存格式）
 * 字段按供应商拆分（遗留兼容），新代码优先用 DB 模型记录。
 */
export interface ModelConfig {
  firstParty: string;
  bedrock: string;
  vertex: string;
  azure: string;
  openai: string;
  deepseek: string;
  google: string;
  grok: string;
  moonshot: string;
  ollama: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  capabilities?: ModelCapability[];
  pricing?: {
    inputPer1M: number;
    outputPer1M: number;
    cacheReadPer1M?: number;
    cacheWritePer1M?: number;
  };
  extendedContextWindows?: Array<{
    suffix: string;
    windowSize: number;
  }>;
}

/**
 * 模型能力枚举
 */
export enum ModelCapability {
  STREAMING = 'streaming',
  FUNCTION_CALLING = 'function_calling',
  VISION = 'vision',
  THINKING = 'thinking',
  EXTENDED_THINKING = 'extended_thinking',
  TOOL_USE = 'tool_use',
  COMPUTER_USE = 'computer_use',
  BASH_SANDBOX = 'bash_sandbox',
  CONTEXT_CACHING = 'context_caching',
  PROMPT_CACHING = 'prompt_caching',
  STRUCTURED_OUTPUT = 'structured_output',
  FILES_API = 'files_api',
  BATCH_API = 'batch_api',
  PARALLEL_TOOL_CALLS = 'parallel_tool_calls',
  IMAGE_INPUT = 'image_input',
  IMAGE_GENERATION = 'image_generation',
  VIDEO_GENERATION = 'video_generation',
  TEXT_TO_VIDEO = 'text_to_video',
  IMAGE_TO_VIDEO = 'image_to_video',
  PDF_INPUT = 'pdf_input',
  CODE_EXECUTION = 'code_execution',
  EMBEDDING = 'embedding',
  TEXT_TO_SPEECH = 'text_to_speech',
  SPEECH_RECOGNITION = 'speech_recognition',
  RERANKING = 'reranking',
  MODERATION = 'moderation',
  AUDIO_INPUT = 'audio_input',
  VIDEO_INPUT = 'video_input',
  IMAGE_EDITING = 'image_editing',
}

// 模型能力函数已迁移到 ModelConfigs.ts，请直接引用

/**
 * 由**能力集合**推导模型类型（`chat` / `image` / `video` / `voice` / `embedding` / `reranking`）。
 *
 * 收敛为单一实现（v7.1）：原先该映射内联在 `/v1/models` 的投影里（`ModelRuntimeAPI`），
 * 而角色模型的"必须为对话模型"校验需要**同一口径** ⇒ 抽为共用函数，避免两处漂移。
 *
 * 覆盖边界（N-40 修复后）：生成类能力全部映射 —— `IMAGE_GENERATION` / `IMAGE_EDITING`
 * ⇒ `image`，`VIDEO_GENERATION` / `TEXT_TO_VIDEO` / `IMAGE_TO_VIDEO` ⇒ `video`。
 *
 * 为什么必须补齐（不是"可选的精确化"）：消费侧 [MediaPage.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/views/MediaPage.tsx)
 * 以 `m.type === 'video'` / `'image'` 做**能力门控**（判断"是否已启用生视频/生图模型"），
 * 漏映射会让"只带 `text_to_video` 的模型"被当成 `chat` ⇒ 媒体页误判"无可用视频模型"。
 *
 * **输入类能力不参与类型判定**（`IMAGE_INPUT` / `AUDIO_INPUT` / `VIDEO_INPUT` / `PDF_INPUT`
 * 等属多模态输入，模型本身仍是对话模型）。
 */
export function deriveModelType(
  capabilities: readonly string[]
): 'image' | 'video' | 'reranking' | 'embedding' | 'voice' | 'chat' {
  if (capabilities.includes(ModelCapability.IMAGE_GENERATION)) return 'image';
  if (capabilities.includes(ModelCapability.IMAGE_EDITING)) return 'image';
  if (capabilities.includes(ModelCapability.VIDEO_GENERATION)) return 'video';
  if (
    capabilities.includes(ModelCapability.TEXT_TO_VIDEO) ||
    capabilities.includes(ModelCapability.IMAGE_TO_VIDEO)
  ) {
    return 'video';
  }
  if (capabilities.includes(ModelCapability.RERANKING)) return 'reranking';
  if (capabilities.includes(ModelCapability.EMBEDDING)) return 'embedding';
  if (
    capabilities.includes(ModelCapability.TEXT_TO_SPEECH) ||
    capabilities.includes(ModelCapability.SPEECH_RECOGNITION)
  ) {
    return 'voice';
  }
  return 'chat';
}

export enum AIMessageRole {
  USER = 'user',
  ASSISTANT = 'assistant',
  SYSTEM = 'system',
  TOOL = 'tool',
}

export interface AIMessage {
  role: AIMessageRole;
  content: string;
  timestamp?: number;
  id?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface AIResponseUsage {
  prompt_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface AIResponse {
  id: string;
  model: string;
  content: string;
  usage?: AIResponseUsage;
  timestamp: number;
  finish_reason?: string;
  tool_calls?: ParsedToolCall[];
}

export interface AIRequestParams {
  model: AIModelType;
  messages: AIMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stop?: string[];
  stream?: boolean;
  tools?: ToolDefinition[];
  /** 取消信号（P0 压缩超时治理 2026-08-13：CompactionOrchestrator 超时需真正中断 LLM 请求） */
  signal?: AbortSignal;
}

export interface AIClient {
  generate(params: AIRequestParams): Promise<AIResponse>;
  stream(params: AIRequestParams): AsyncGenerator<AIResponse>;
  getModelInfo(
    model: AIModelType
  ): Promise<{ name: string; contextWindow: number }>;
}

export interface AIServiceConfig {
  defaultModel: string;
  apiKey: string;
  baseUrl?: string;
  timeout?: number;
  maxRetries?: number;
  /**
   * 本次调用的归属会话 ID（2026-11-08，真机 `pdca_mw7rsd9j`）。
   *
   * 缺省 ⇒ `llm_call_records` / `cost_records` 落到 `'default'` 桶；非 chat 管线
   * （长程任务、子代理）须显式传任务/会话 ID，否则用量无法按任务归属。
   */
  sessionId?: string;
}

export interface AIService {
  generate(
    messages: AIMessage[],
    model?: string,
    options?: Partial<AIRequestParams>
  ): Promise<AIResponse>;
  stream(
    messages: AIMessage[],
    model?: string,
    options?: Partial<AIRequestParams>
  ): AsyncGenerator<AIResponse>;
  setDefaultModel(model: string): void;
  getDefaultModel(): string;
  updateConfig(config: Partial<AIServiceConfig>): void;
  getConfig(): AIServiceConfig;
}

// LLM类型定义（从llm/types.ts整合）
export interface LLMConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
}

/**
 * 文本内容片段（多模态）
 */
export interface TextContentPart {
  type: 'text';
  text: string;
}

/**
 * 图片内容片段（多模态）
 * 支持 URL 引用或 Base64 内联
 */
export interface ImageContentPart {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
}

/**
 * 多模态内容片段联合类型
 */
export type ContentPart = TextContentPart | ImageContentPart;

/**
 * @see {@link DataMessage}（协议/存储向模型；与领域模型形状不等价，勿直接互换）
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** 纯文本内容（向后兼容） */
  content: string;
  /** 多模态内容（可选）：存在时优先于 content */
  multimodal?: ContentPart[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  tool_result?: {
    tool_call_id: string;
    content: string;
    is_error: boolean;
  };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatResponse {
  content: string;
  model?: string;
  stop_reason: 'stop' | 'tool_calls' | 'max_tokens';
  /**
   * 上游**原始**结束原因（`length` / `end_turn` / `tool_use` / `STOP` …）。
   *
   * 2026-11-28（真机排查）：`stop_reason` 是归一化后的三分域，把 `length` 折叠成
   * `max_tokens`、把无法识别的一律压成 `stop` ⇒ 事后**无法还原**上游到底给了什么
   * （真机 `finishReason` 只出现 stop/tool_calls/unknown，四处找不到 `length` 的证据）。
   * 这里只承载、不参与判定：判定仍读 `stop_reason`，本字段仅供日志/排查归因。
   */
  raw_stop_reason?: string;
  tool_calls?: ParsedToolCall[];
  /**
   * N-1（2026-11-06 真机长程任务）：被 `max_tokens` 截断时**参数尚未写完**的工具调用。
   *
   * 参数是半截 JSON（`arguments._raw`），**绝不可执行**；仅供上层"截断续写"归因使用
   * （例如识别出"正在写哪个文件"，把续写目标告诉模型，避免重试后丢失写入意图）。
   */
  partial_tool_calls?: ParsedToolCall[];
  /**
   * 2026-11-09（真机工具自检）：非流式响应里的**思考内容**（OpenAI 兼容的 `reasoning_content`）。
   *
   * 流式有 thinking chunk，非流式只有这个字段。此前 `toChatResponse` 把它丢了 ⇒
   * 「只思考、正文为空」的一轮在上层表现为"空回复"（真机 `kind="empty" textPreview=""`，
   * 重试文案也指错方向）。这里只承载、不渲染：可见正文仍以 `content` 为准。
   */
  reasoning?: string | null;
  usage?: {
    prompt_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

/**
 * 将图片文件路径/Buffer 转为 ImageContentPart
 * 支持 URL、文件路径、Buffer 三种输入
 */
export function imageToContentPart(
  input: string | Buffer,
  detail?: 'auto' | 'low' | 'high'
): ImageContentPart {
  if (typeof input === 'string') {
    if (
      input.startsWith('http://') ||
      input.startsWith('https://') ||
      input.startsWith('data:')
    ) {
      return { type: 'image_url', image_url: { url: input, detail } };
    }

    const buffer = readFileSync(input);
    const ext = input.split('.').pop()?.toLowerCase() || 'png';
    const mimeMap: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
      bmp: 'image/bmp',
    };
    const mime = mimeMap[ext] || 'image/png';

    return {
      type: 'image_url',
      image_url: {
        url: `data:${mime};base64,${buffer.toString('base64')}`,
        detail,
      },
    };
  }

  return {
    type: 'image_url',
    image_url: {
      url: `data:image/png;base64,${input.toString('base64')}`,
      detail,
    },
  };
}
