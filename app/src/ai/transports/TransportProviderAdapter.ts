/**
 * TransportProviderAdapter — AIProvider ↔ BaseTransport 桥接层
 *
 * 允许现有 Provider 将消息转换、请求构建、响应归一化委托给 BaseTransport 实现，
 * 从而消除 Provider 与 Transport 之间的传输逻辑重复。
 *   使用示例:
 *     class MyProvider implements AIProvider {
 *       private transport = new MessagesApiTransport();
 *     private adapter = new TransportProviderAdapter(this.transport);
 *
 *     async chat(messages, options) {
 *       const request = this.adapter.buildRequest({ model, messages, tools });
 *       const raw = await this.callAPI(request);
 *       return this.adapter.toChatResponse(raw, model);
 *     }
 *   }
 */
import type { BaseTransport } from './BaseTransport';
import { getLogger } from '@openliri/infra/monitoring';
import {
  looksTruncated,
  parseModelJsonObject,
} from '@openliri/infra/utils/json';
// 参数 JSON 解析失败的保留键诊断（2026-10-27，见该文件头注）
import { withArgParseError } from '@openliri/infra/utils/toolContract/argParseError';
import type {
  NormalizedResponse,
  NormalizedToolCall,
  TransportRequestParams,
  TransportThinkingConfig,
} from './types';
import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
  ParsedToolCall,
} from '../models/types';

const logger = getLogger('ai:transports:adapter');

/**
 * 将 Provider 的 ToolDefinition[] 转换为 Transport 的 tool 格式
 */
function extractToolDefs(
  tools?: ToolDefinition[]
): TransportRequestParams['tools'] {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
  }));
}

/**
 * 将 Provider 的 ChatMessage[] 转换为 Transport 的 message 格式
 */
function extractMessages(
  messages: ChatMessage[]
): TransportRequestParams['messages'] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    tool_call_id: m.tool_call_id,
    tool_calls: m.tool_calls as Array<Record<string, unknown>> | undefined,
    // 有图原样带出；无图不写字段（保证无图请求体逐字节不变）
    ...(m.multimodal && m.multimodal.length > 0
      ? { multimodal: m.multimodal }
      : {}),
  }));
}

/**
 * 将 NormalizedToolCall 转换为 Provider 的 ParsedToolCall
 */
function toParsedToolCall(tc: NormalizedToolCall): ParsedToolCall {
  // 2026-10-22：解析失败**不再静默兜底** —— 原先 `catch { args = {} }` 把"参数 JSON 非法/
  // 被截断"变成"参数为空"，下游只看到缺参（实测：`file_write` 连报
  // `The "path" property must be of type string, got undefined`，日志里毫无线索）。
  // 先走共享修复链（Windows 单反斜杠等非法转义可救回）；确实救不回才带诊断降级。
  //
  // 2026-10-27（真机 14:01:13Z，`rawLength=12068` 的 file_write 参数解析失败）：**只记日志
  // 不够** —— 模型收到的仍是「Missing required parameter」，无法区分"漏传"与"输出被截断"，
  // 只能重复同一调用直至 `diminishing_returns`。此处改为带**保留键诊断**（`{}` + 原始长度），
  // 由 `ToolRegistry` 的缺参分支转成可操作建议，并在执行前剥除（见 `toolContract/argParseError`）。
  const args = parseModelJsonObject(tc.arguments);
  if (!args) {
    const rawLength = tc.arguments?.length ?? 0;
    const preview = (tc.arguments ?? '').slice(0, 200);
    logger.warn('工具调用参数 JSON 无法解析，按空参数继续（已附诊断）', {
      toolName: tc.name,
      toolCallId: tc.id,
      rawLength,
      rawPreview: preview,
    });
    // 2026-10-27：保留键**只带长度**。该键会随 assistant `tool_calls` 落盘并在后续轮
    // 回放给模型（真机 `session_mvqstue8ecef7606df`），原始前缀只进上面的日志。
    // 2026-11-28：补 `truncated` —— 让工具侧文案能区分「输出被截断（分段重发）」与
    // 「转义写法损坏（修正后重发）」，避免模型对已完整的串反复原样重试。
    return {
      id: tc.id,
      name: tc.name,
      arguments: withArgParseError({
        rawLength,
        truncated: looksTruncated(tc.arguments ?? ''),
      }),
    };
  }
  return { id: tc.id, name: tc.name, arguments: args };
}

/**
 * 将 NormalizedResponse 的 finishReason 映射为 ChatResponse 的 stop_reason
 */
function mapFinishReason(reason: string): ChatResponse['stop_reason'] {
  if (reason === 'stop' || reason === 'end_turn') return 'stop';
  if (reason === 'tool_calls' || reason === 'tool_use') return 'tool_calls';
  if (reason === 'length' || reason === 'max_tokens') return 'max_tokens';
  return 'stop';
}

export class TransportProviderAdapter {
  constructor(public readonly transport: BaseTransport) {}

  /**
   * 构建 API 请求参数
   * 委托给 transport.buildRequest()
   */
  buildRequest(params: {
    model: string;
    messages: ChatMessage[];
    tools?: ToolDefinition[];
    systemPrompt?: string;
    temperature?: number;
    maxTokens?: number;
    stream?: boolean;
    /** 2026-10-23（`/effort` 第二步）：思考配置，原样交给 transport 序列化 */
    thinking?: TransportThinkingConfig;
    extra?: Record<string, unknown>;
  }): Record<string, unknown> {
    return this.transport.buildRequest({
      model: params.model,
      messages: extractMessages(params.messages),
      tools: extractToolDefs(params.tools),
      systemPrompt: params.systemPrompt,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      stream: params.stream,
      thinking: params.thinking,
      extra: params.extra,
    });
  }

  /**
   * 归一化提供商原始响应
   * 委托给 transport.normalizeResponse()
   */
  normalizeResponse(raw: unknown): NormalizedResponse {
    return this.transport.normalizeResponse(raw);
  }

  /**
   * 将归一化响应转换为 ChatResponse
   * @param normalized 归一化响应
   * @param model 模型名称（覆盖 normalized.model）
   */
  toChatResponse(normalized: NormalizedResponse, model?: string): ChatResponse {
    const result: ChatResponse = {
      content: normalized.content ?? '',
      model: model || normalized.model,
      stop_reason: mapFinishReason(normalized.finishReason),
      // 2026-11-28：保留上游原始值（`mapFinishReason` 会把 length/未知值折叠掉）——
      // 排查"到底是不是被截断"必须能读到原始 `finish_reason`，不能靠事后推断。
      ...(normalized.finishReason
        ? { raw_stop_reason: normalized.finishReason }
        : {}),
      usage: {
        prompt_tokens: normalized.usage.inputTokens,
        completion_tokens: normalized.usage.outputTokens,
        cache_read_input_tokens: normalized.usage.cacheReadTokens,
        cache_creation_input_tokens: normalized.usage.cacheCreationTokens,
        total_tokens: normalized.usage.totalTokens,
      },
    };

    if (normalized.toolCalls.length > 0) {
      result.tool_calls = normalized.toolCalls.map(toParsedToolCall);
    }

    // 2026-11-09：非流式思考内容必须透传 —— 丢了它，「只思考、正文为空」的一轮
    // 在上层就成了"空回复"（真机 kind="empty"）。可见正文仍以 content 为准。
    if (normalized.reasoning) {
      result.reasoning = normalized.reasoning;
    }

    return result;
  }

  /**
   * 工具定义格式转换：Transport tool 格式 → Provider ToolDefinition[]
   */
  toToolDefinitions(
    tools?: TransportRequestParams['tools']
  ): ToolDefinition[] | undefined {
    if (!tools || tools.length === 0) return undefined;
    return tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  /**
   * 提取系统提示和纯消息（分离 system 消息）
   */
  splitMessages(messages: ChatMessage[]): {
    systemPrompt: string;
    chatMessages: ChatMessage[];
  } {
    const systemMessages = messages.filter((m) => m.role === 'system');
    const nonSystemMessages = messages.filter((m) => m.role !== 'system');
    return {
      systemPrompt: systemMessages.map((m) => m.content).join('\n'),
      chatMessages: nonSystemMessages,
    };
  }
}
