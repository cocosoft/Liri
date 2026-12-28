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
/**
 * AI 消息 / 服务契约（infra 层）
 *
 * 2026-12-08：从 `app/src/ai/models/types.ts` 与 `app/src/ai/providers/AIProvider.ts`
 * **下沉**到 infra（纯类型 + 一个枚举，零运行时依赖），使 `packages/*`（如 knowledge）
 * 可以依赖 AI 契约而**不 import app**（R00-001 / package-independence）。
 *
 * app 侧原文件保持**原样再导出** ⇒ 既有导入面与运行时身份不变（零改动）。
 */

import type { ToolResultImage } from '../toolContract/ToolResult';

/** AI 模型类型 — 字符串别名（模型名完全由 DB `model_registry` 定义） */
export type AIModelType = string;

export enum AIMessageRole {
  USER = 'user',
  ASSISTANT = 'assistant',
  SYSTEM = 'system',
  TOOL = 'tool',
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
    /** 模型可见出参结构（#1617；与执行期校验同源） */
    output_schema?: Record<string, unknown>;
  };
}

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** 文本内容片段（多模态） */
export interface TextContentPart {
  type: 'text';
  text: string;
}

/** 图片内容片段（多模态）：URL 引用或 Base64 内联 */
export interface ImageContentPart {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
}

/** 多模态内容片段联合类型 */
export type ContentPart = TextContentPart | ImageContentPart;

/**
 * 对话消息（provider 请求面）
 *
 * 2026-12-10 由 `app/src/ai/models/types.ts` 下沉：`context-engine` 等包需要同一份
 * 消息契约而不得 import app（R00-001）。app 侧原文件保持原样再导出。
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
  /**
   * 工具结果图片引用（T-11 Phase B1）：
   * 请求构建前由 provider 能力门（`app/src/ai/toolResultImages.ts`）读取并转为
   * `multimodal` 图片块；不支持的路由剥离该字段并回落文本（请求体与现状一致）。
   */
  toolResultImages?: ToolResultImage[];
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

/**
 * Provider 归一化响应（2026-12-10 由 `app/src/ai/models/types.ts` 下沉）
 *
 * `stop_reason` 是归一化后的三分域；`raw_stop_reason` 只承载上游原值、不参与判定。
 */
export interface ChatResponse {
  content: string;
  model?: string;
  stop_reason: 'stop' | 'tool_calls' | 'max_tokens';
  /**
   * 上游**原始**结束原因（`length` / `end_turn` / `tool_use` / `STOP` …）。
   *
   * 2026-11-28（真机排查）：`stop_reason` 把 `length` 折叠成 `max_tokens`、
   * 无法识别的一律压成 `stop` ⇒ 事后**无法还原**上游到底给了什么。
   * 这里只承载、不参与判定：判定仍读 `stop_reason`，本字段仅供日志/排查归因。
   */
  raw_stop_reason?: string;
  tool_calls?: ParsedToolCall[];
  /**
   * N-1（2026-11-06 真机长程任务）：被 `max_tokens` 截断时**参数尚未写完**的工具调用。
   *
   * 参数是半截 JSON（`arguments._raw`），**绝不可执行**；仅供上层"截断续写"归因使用。
   */
  partial_tool_calls?: ParsedToolCall[];
  /**
   * 2026-11-09（真机工具自检）：非流式响应里的**思考内容**（OpenAI 兼容的 `reasoning_content`）。
   * 只承载、不渲染：可见正文仍以 `content` 为准。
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

/**
 * 重排序请求参数
 */
export interface RerankRequest {
  /** 重排序模型名（由调用方通过 modelRouter.resolve('reranking') 解析后传入） */
  model?: string;
  /** 查询文本 */
  query: string;
  /** 候选文档列表 */
  documents: string[];
  /** 返回条数 */
  topN?: number;
  /** 是否返回原文 */
  returnDocuments?: boolean;
}

/**
 * 重排序结果
 */
export interface RerankResult {
  results: Array<{
    /** 原始 documents 数组中的索引 */
    index: number;
    /** 原文（returnDocuments=true 时返回） */
    document?: string;
    /** 相关度分数 0-1 */
    relevanceScore: number;
  }>;
  model: string;
  usage?: { totalTokens: number };
}
