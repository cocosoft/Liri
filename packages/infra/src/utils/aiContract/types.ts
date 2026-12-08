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
  };
}

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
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
