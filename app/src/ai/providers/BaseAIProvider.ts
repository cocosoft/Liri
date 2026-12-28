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
 * BaseAIProvider — AI Provider 抽象基类
 *
 * 所有 Provider 必须继承此类，统一管理：
 * - 模型解析（通过 ModelRouter）
 * - API Key / Base URL 解析（DB → env 两层回退）
 * - Transport 适配器
 * - SSE 流式解析（三种格式：openai / anthropic / google）
 * - 重试机制（withRetry + 指数退避）
 * - 工具注册 & 执行器
 * - HTTP 错误处理
 */
import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
} from '../models/types';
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
import { resolveModelRoute, RouteKey } from '../router/resolveModelRoute.js';
import type { RouteKey as RouteKeyType } from '@openliri/infra/utils/aiContract/routes';
import type { TaskType } from '../modelRouter';
import { ModelRegistry } from '../models/ModelRegistry';
import type { APIProvider } from '../models/ModelConfigs';
import { configManager } from '@openliri/infra/config/ConfigManager';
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
import { BaseAIProviderParseBase } from './baseProviderParseBase';

export {
  SSEFormat,
  resolveStreamReadRetryBudget,
  describeChatFinishReason,
} from './baseProviderSupport';
export type { BaseProviderOptions, RetryConfig } from './baseProviderSupport';

export abstract class BaseAIProvider
  extends BaseAIProviderParseBase
  implements AIProvider
{
  async resolveModel(
    taskType?: TaskType,
    options?: ChatOptions
  ): Promise<string> {
    // 1. ChatOptions 中的 model 优先
    if (options?.model) return options.model;

    // 2. 构造函数默认模型
    if (this.options.defaultModel) return this.options.defaultModel;

    // 3. 统一模型路由：带任务类型解析
    if (taskType) {
      const route = TASK_TO_ROUTE[taskType] ?? RouteKey.CHAT;
      const mapped = await resolveModelRoute(route);
      if (mapped) return mapped;
    }

    // 4. 再试一次无 taskType 的 chat 路由
    const model = await resolveModelRoute(RouteKey.CHAT);
    if (model) return model;

    throw new AppError(
      `无法解析模型: Provider ${this.id} 未配置模型`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1001'
    );
  }

  // ============================================================
  // API Key 解析（DB → env 两层回退）
  // ============================================================

  /**
   * 解析 API Key。
   *
   * 回退链：DB 持久化（ModelRegistry） > 环境变量。
   *
   * @returns API Key 或 undefined
   */
  protected resolveApiKey(): string | undefined {
    // 1. 先从 DB（ModelRegistry）读取
    try {
      const registry = ModelRegistry.getInstance();
      const providerConfig = registry.getProviderConfig(this.id as APIProvider);
      if (providerConfig?.apiKey) return providerConfig.apiKey;
    } catch (err) {
      // 忽略异常，回退到环境变量
    }

    // 2. 环境变量回退
    if (this.options.envApiKey) {
      const envKey = configManager.env(this.options.envApiKey);
      if (envKey) return envKey;
    }

    return undefined;
  }

  // ============================================================
  // Base URL 解析（DB → options 两层回退）
  // ============================================================

  /**
   * 解析 Base URL。
   *
   * 回退链：DB 持久化（ModelRegistry） > options.defaultBaseUrl。
   *
   * @returns Base URL 或 undefined
   */
  protected resolveBaseUrl(): string | undefined {
    try {
      const registry = ModelRegistry.getInstance();
      const providerConfig = registry.getProviderConfig(this.id as APIProvider);
      if (providerConfig?.baseUrl) return providerConfig.baseUrl;
    } catch (err) {
      // 忽略异常
    }

    return this.options.defaultBaseUrl;
  }

  // ============================================================
  // 重试机制
  // ============================================================

  /**
   * 判断 HTTP 状态码是否需要退避重试。
   *
   * @param status - HTTP 状态码
   * @returns 是否应退避
   */

  async preconnect(): Promise<void> {
    const baseUrl = this.resolveBaseUrl();
    if (!baseUrl) return;

    try {
      await fetch(baseUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      // 预连接失败不抛出
    }
  }

  // ============================================================
  // 思考模式 / 结构化输出 / 压缩通知
  // ============================================================

  /**
   * 当前模型是否支持思考模式（子类按需覆盖）。
   *
   * @param _model - 模型名
   * @returns 默认 false
   */
  supportsThinking(_model: string): boolean {
    return false;
  }

  /**
   * 当前模型是否支持结构化输出（子类按需覆盖）。
   *
   * @param _model - 模型名
   * @returns 默认 false
   */
  supportsStructuredOutputs(_model: string): boolean {
    return false;
  }

  /**
   * 通知压缩事件（重置 529 错误计数）。
   * 当外部触发上下文压缩时，重置退避状态以避免过激退避。
   */
  notifyCompaction(): void {
    this.consecutive529Errors = 0;
  }

  // ============================================================
  // HTTP 错误处理
  // ============================================================

  /**
   * HTTP 响应错误统一处理。
   * 将 HTTP 状态码和状态文本包装为 AppError 抛出。
   *
   * @param response - HTTP Response 对象
   * @param context - 错误上下文描述（可选）
   */
  protected handleHttpError(response: Response, context?: string): never {
    const status = response.status;
    const statusText = response.statusText;
    const message = `${this.id} API error: ${status} - ${statusText}${
      context ? ` (${context})` : ''
    }`;

    throw new AppError(
      message,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      String(status)
    );
  }

  // ============================================================
  // SSE 流式读取（三种格式分发）
  // ============================================================

  /**
   * P2-13/T-1 统一修复：带无数据超时的 reader.read()。
   * Provider 返回 200 后 SSE body 流中断时，原生 reader.read() 会永久挂起，
   * 导致 streamMessage 卡在 await gen.next()、会话互斥锁（SimpleMutex）永久不释放。
   * 各 Provider 的流式读取统一调用此方法。
   *
   * 超时策略（2026-08-18 优化；2026-11-06 N-12 对齐调用方看门狗）：
   * - 首 chunk（TTFB）：默认 120s，覆盖推理模型（GLM-Z1/DeepSeek-R1）长时间思考
   * - 后续 chunk：默认 90s，覆盖网络抖动/服务端短暂停滞
   * - 重试次数：**由 `resolveStreamReadRetryBudget` 收敛** —— 首块最多 1 次（120s×2=240s
   *   < 调用方 TTFB 300s）；块间 **0 次**（90s < 调用方空闲竞速 120s）。
   *   原实现固定 2 次 ⇒ 内部重试活过调用方超时，形成孤儿重试（真机回合卡住约 4 分钟）。
   *
   * 诊断日志（module: ai:baseProvider，排查超时用）：
   * - debug：每块读取（序号/字节数）、流正常结束
   * - warn：超时（idle 时长/已读块数/总耗时/场景分类）、读取异常、cancel 失败
   *
   * @param reader - response.body.getReader() 返回的 reader
   * @param timeoutMs - 无数据超时（默认 90s，首 chunk 自动用 120s）
   * @param timeoutRetries - 期望的超时重试次数（默认 2 次；经 `resolveStreamReadRetryBudget` 收敛后生效）
   */

  setToolRegistry(registry: ToolRegistry | null): void {
    this.toolRegistry = registry;
  }

  /**
   * 设置工具执行器。
   *
   * @param executor - 工具执行器实例或 null
   */
  setToolExecutor(executor: IToolExecutor | null): void {
    this.toolExecutor = executor;
  }

  // ============================================================
  // API Key 运行时设置
  // ============================================================

  /**
   * 运行时设置 API Key（子类可覆盖做额外处理）。
   *
   * @param _key - API Key
   */
  setApiKey(_key: string): void {
    // 子类按需覆盖
  }

  // ============================================================
  // 配置验证
  // ============================================================

  /**
   * 验证配置是否合法。
   *
   * @param config - Provider 配置
   * @returns 验证结果（包含错误 / 警告列表）
   */
  validateConfig(config: ProviderConfig): ProviderValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!config.apiKey && !this.resolveApiKey()) {
      warnings.push(`未配置 API Key（Provider: ${this.id}）`);
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  // ============================================================
  // 抽象方法（子类必须实现）
  // ============================================================

  /**
   * 非流式聊天。
   *
   * @param messages - 消息列表
   * @param options - 选项（工具定义、模型选择等）
   * @returns 完整 ChatResponse
   */
  abstract chat(
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse>;

  /**
   * 流式聊天。
   *
   * @param messages - 消息列表
   * @param options - 选项
   * @returns AsyncGenerator，产出文本/思考分块，最终返回 ChatResponse
   */
  abstract chatStream(
    messages: ChatMessage[],
    options?: ChatOptions
  ): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse, unknown>;

  /**
   * 获取支持的模型列表。
   *
   * @returns 模型名数组
   */
  abstract listModels(): Promise<string[]>;
}
