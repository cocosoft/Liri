/**
 * BaseAIProvider SSE 解析基类（P3-3 #1824/#1826 自 BaseAIProvider.ts 抽出）
 */
import {
  parseToolCallArguments,
  type PendingToolCall,
} from './streamToolCalls';
import type { TransportStreamEvent } from '../transports/types';
import { BaseAIProviderStreamBase } from './baseProviderStreamBase';

export abstract class BaseAIProviderParseBase extends BaseAIProviderStreamBase {
  protected parseOpenaiSSELine(
    json: Record<string, unknown>,
    onEvent: (event: TransportStreamEvent) => void,
    pendingToolCalls?: Map<number, PendingToolCall>
  ): void {
    const choices = json.choices as Array<Record<string, unknown>> | undefined;
    if (!choices || !choices[0]) return;

    const delta = (choices[0].delta || {}) as Record<string, unknown>;
    const finishReason = choices[0].finish_reason as string | undefined;

    // 1. 文本内容
    if (delta.content) {
      onEvent({ type: 'text', content: delta.content as string });
    }

    // 2. 思考过程
    if (delta.reasoning_content) {
      onEvent({
        type: 'thinking',
        content: delta.reasoning_content as string,
      });
    }

    // 3. 工具调用分片累积（按 index 合并）
    const streamToolCalls = delta.tool_calls as
      | Array<Record<string, unknown>>
      | undefined;
    if (streamToolCalls && pendingToolCalls) {
      for (const tc of streamToolCalls) {
        const idx = tc.index as number;
        const func = tc.function as Record<string, unknown> | undefined;

        let pending = pendingToolCalls.get(idx);
        if (!pending) {
          pending = { id: '', name: '', arguments: '' };
          pendingToolCalls.set(idx, pending);
        }
        if (tc.id) pending.id = tc.id as string;
        if (func) {
          if (func.name) pending.name = func.name as string;
          if (func.arguments) pending.arguments += func.arguments as string;
        }
      }
    }

    // 4. 用量
    const usage = json.usage as Record<string, number> | undefined;
    if (usage) {
      const inputTokens = usage.prompt_tokens || 0;
      const outputTokens = usage.completion_tokens || 0;
      // [v1.2] 三级回退 cache 提取（OpenAI → Anthropic → DeepSeek）
      const cacheRead =
        (
          (json.usage as Record<string, unknown>)?.prompt_tokens_details as
            | Record<string, number>
            | undefined
        )?.cached_tokens ??
        usage.cache_read_input_tokens ??
        usage.prompt_cache_hit_tokens ??
        0;
      const cacheCreation =
        usage.cache_creation_input_tokens ??
        usage.prompt_cache_miss_tokens ??
        0;
      onEvent({
        type: 'usage',
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: cacheRead,
          cacheCreationTokens: cacheCreation,
          totalTokens: inputTokens + outputTokens,
        },
      });
    }

    // 5. 完成：tool_calls 触发 tool_call 事件
    if (
      finishReason === 'tool_calls' &&
      pendingToolCalls &&
      pendingToolCalls.size > 0
    ) {
      const sortedCalls = Array.from(pendingToolCalls.entries())
        .sort(([a], [b]) => a - b)
        .map(([_, tc]) => ({
          id: tc.id,
          name: tc.name,
          arguments: parseToolCallArguments(tc.arguments),
        }));

      onEvent({
        type: 'tool_call',
        call: {
          id: sortedCalls[0]?.id || '',
          name: sortedCalls[0]?.name || '',
          arguments: JSON.stringify(sortedCalls[0]?.arguments || {}),
        },
      });

      pendingToolCalls.clear();
    }

    // 6. 最终完成
    if (finishReason && finishReason !== 'tool_calls') {
      const responseModel = json.model as string | undefined;
      const responseId = json.id as string | undefined;
      onEvent({
        type: 'done',
        response: {
          content: null,
          toolCalls: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 0,
          },
          reasoning: null,
          finishReason,
          model: responseModel || '',
          id: responseId || '',
        },
      });
    }
  }

  // ============================================================
  // Anthropic 格式 SSE 解析
  // ============================================================

  /**
   * 解析 Anthropic Messages API 格式的 SSE 数据行。
   *
   * 处理事件类型：
   * - content_block_delta（text_delta / thinking_delta）
   * - content_block_start（tool_use）
   * - content_block_delta.tool_use（partial_json 累积）
   * - message_delta（stop_reason + usage）
   * - message_stop（done 事件）
   *
   * @param json - 解析后的 SSE JSON 对象
   * @param onEvent - 事件回调
   * @param pendingToolCalls - tool_calls 累积容器
   */
  protected parseAnthropicSSELine(
    json: Record<string, unknown>,
    onEvent: (event: TransportStreamEvent) => void,
    pendingToolCalls?: Map<number, PendingToolCall>
  ): void {
    const type = json.type as string | undefined;

    switch (type) {
      case 'content_block_delta': {
        const delta = (json.delta || {}) as Record<string, unknown>;
        const deltaType = delta.type as string | undefined;

        if (deltaType === 'text_delta' && delta.text) {
          onEvent({ type: 'text', content: delta.text as string });
        }
        if (deltaType === 'thinking_delta' && delta.thinking) {
          onEvent({
            type: 'thinking',
            content: delta.thinking as string,
          });
        }
        // Anthropic 的 tool_use delta 子类型：参数是**分片到达**的 partial_json，
        // 必须按 index 累积到 pendingToolCalls（message_delta 收尾时统一 JSON.parse）。
        // ⚠️ 2026-11-15（P3-2 附带缺陷修复）：本块此前是**另一个** `case 'content_block_delta'`
        // —— 重复的 case 标签使这段成为**不可达代码** ⇒ 工具参数永远累积不到（收尾组装拿到空串）。
        // 已并入同一 case；`no-duplicate-case` 规则同批开启，防再犯。
        if (
          deltaType === 'input_json_delta' &&
          delta.partial_json &&
          pendingToolCalls
        ) {
          const idx = (json.index as number) || 0;
          const pending = pendingToolCalls.get(idx);
          if (pending) {
            pending.arguments += delta.partial_json as string;
          }
        }
        break;
      }

      case 'content_block_start': {
        const contentBlock = (json.content_block || {}) as Record<
          string,
          unknown
        >;
        if (contentBlock.type === 'tool_use' && pendingToolCalls) {
          const idx = (json.index as number) || 0;
          pendingToolCalls.set(idx, {
            id: (contentBlock.id as string) || '',
            name: (contentBlock.name as string) || '',
            arguments: '',
          });
        }
        break;
      }

      case 'message_delta': {
        const delta = (json.delta || {}) as Record<string, unknown>;
        const stopReason = delta.stop_reason as string | undefined;

        // tool_use 停止 → 组装 tool_calls
        if (
          stopReason === 'tool_use' &&
          pendingToolCalls &&
          pendingToolCalls.size > 0
        ) {
          const sortedCalls = Array.from(pendingToolCalls.entries())
            .sort(([a], [b]) => a - b)
            .map(([_, tc]) => ({
              id: tc.id,
              name: tc.name,
              arguments: parseToolCallArguments(tc.arguments),
            }));

          onEvent({
            type: 'tool_call',
            call: {
              id: sortedCalls[0]?.id || '',
              name: sortedCalls[0]?.name || '',
              arguments: JSON.stringify(sortedCalls[0]?.arguments || {}),
            },
          });

          pendingToolCalls.clear();
        }

        // 用量
        const usage = json.usage as Record<string, number> | undefined;
        if (usage) {
          onEvent({
            type: 'usage',
            usage: {
              inputTokens: usage.input_tokens || 0,
              outputTokens: usage.output_tokens || 0,
              cacheReadTokens: usage.cache_read_input_tokens || 0,
              cacheCreationTokens: usage.cache_creation_input_tokens || 0,
              totalTokens:
                (usage.input_tokens || 0) + (usage.output_tokens || 0),
            },
          });
        }
        break;
      }

      case 'message_stop': {
        onEvent({
          type: 'done',
          response: {
            content: null,
            toolCalls: [],
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              totalTokens: 0,
            },
            reasoning: null,
            finishReason: 'end_turn',
            model: (json.model as string) || '',
            id: (json.id as string) || '',
          },
        });
        break;
      }
    }
  }

  // ============================================================
  // Google 格式 SSE 解析
  // ============================================================

  /**
   * 解析 Google Gemini 格式的 SSE 数据行。
   *
   * 格式：data: {"candidates": [...], "usageMetadata": {...}}
   *
   * @param json - 解析后的 SSE JSON 对象
   * @param onEvent - 事件回调
   */
  protected parseGoogleSSELine(
    json: Record<string, unknown>,
    onEvent: (event: TransportStreamEvent) => void
  ): void {
    const candidates = json.candidates as
      | Array<Record<string, unknown>>
      | undefined;
    if (!candidates || !candidates[0]) return;

    const content = candidates[0].content as
      | Record<string, unknown>
      | undefined;
    if (!content) return;

    const parts = (content.parts || []) as Array<Record<string, unknown>>;
    for (const part of parts) {
      if (part.text) {
        onEvent({ type: 'text', content: part.text as string });
      }
    }

    // finishReason
    const finishReason = candidates[0].finishReason as string | undefined;
    if (finishReason) {
      onEvent({
        type: 'done',
        response: {
          content: null,
          toolCalls: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 0,
          },
          reasoning: null,
          finishReason: finishReason.toLowerCase(),
          model: (json.modelVersion as string) || '',
          id: '',
        },
      });
    }

    // usageMetadata
    const usage = json.usageMetadata as Record<string, number> | undefined;
    if (usage) {
      onEvent({
        type: 'usage',
        usage: {
          inputTokens: usage.promptTokenCount || 0,
          outputTokens: usage.candidatesTokenCount || 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens:
            (usage.promptTokenCount || 0) + (usage.candidatesTokenCount || 0),
        },
      });
    }
  }

  // ============================================================
  // 工具注册 & 执行器
  // ============================================================

  /**
   * 设置工具注册表。
   *
   * @param registry - 工具注册表实例或 null
   */
}
