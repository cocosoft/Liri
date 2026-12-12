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
 * stepRequest —— 「组装请求 → 流式 → 判 tool_calls」的**单一 step 原语**（L3，2026-12-12）
 *
 * **背景**：同一件事实在两条链里各写一遍 ——
 *  1. 外层 turn 尝试循环（`orchestrator/streamMessageAttempts.ts`）：TTFB 心跳 / 上下文降级 /
 *     max_tokens 截断续写等**重试策略**；
 *  2. 工具循环推理轮（`streamingLlm.ts`）：工具轮输出预算（`max_output_tokens` 与聊天级取大、
 *     截断续接放大）等**预算策略**。
 *
 * 两者策略不同（各自 owner，不在此合并），但**请求形状**与**"本轮有没有 tool_calls"的判定口径**
 * 完全相同 ⇒ 收敛到本模块，避免"一处加字段、另一处漏加"（先例：`toolCallDeclarations` 收口
 * 声明形状）。
 *
 * **边界（本模块不做什么）**：
 *  - 不发起请求、不做重试/降级/超时（策略留在各自 owner）；
 *  - 不落事件、不写日志（观测点保持在各链原位）。
 */

import type { ChatMessage, ChatResponse, ToolDefinition } from '@modules/ai';

/** 单次 step 请求的可覆盖项（与 `options` 展开合并，**排在最后** ⇒ 覆盖同名键） */
export interface StepRequestOverrides {
  maxTokens: number;
  signal?: AbortSignal;
  /** 无工具时显式 `undefined`（不发空数组：若干 provider 会因此判定为"有工具但为空"） */
  tools?: ToolDefinition[];
}

/** 一次 step 请求：可直接交给 `activeClient.streamMessage(messages, options)` */
export interface StepLlmRequest {
  messages: ChatMessage[];
  overrides: StepRequestOverrides;
}

/**
 * 组装一次 step 请求。
 *
 * `messages` 只做类型收窄（运行时仍是**同一引用**，调用方的数组改动仍对下一次请求生效）；
 * `overrides` 由调用方与自己的 `options` 展开合并（`{ ...options, ...overrides }`）。
 */
export function buildStepLlmRequest(params: {
  /** 本轮要发送的消息（循环内可能被替换，故按引用传递） */
  messages: readonly Record<string, unknown>[];
  maxTokens: number;
  signal?: AbortSignal;
  toolDefinitions?: readonly ToolDefinition[];
}): StepLlmRequest {
  const toolDefinitions = params.toolDefinitions;
  return {
    messages: params.messages as unknown as ChatMessage[],
    overrides: {
      maxTokens: params.maxTokens,
      signal: params.signal,
      tools:
        toolDefinitions && toolDefinitions.length > 0
          ? (toolDefinitions as ToolDefinition[])
          : undefined,
    },
  };
}

/**
 * 本轮响应是否带工具调用（**唯一边界判定**：`tool_calls` 非空）。
 *
 * 两条链此前各写一遍 `response.tool_calls && response.tool_calls.length > 0`；口径写死一处，
 * 避免出现"空数组算有调用"或"undefined 崩溃"的第二套解释（CS02：判定不靠内容字符串）。
 */
export function hasStepToolCalls(
  response: Pick<ChatResponse, 'tool_calls'> | null | undefined
): boolean {
  return (response?.tool_calls?.length ?? 0) > 0;
}
