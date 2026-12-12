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
 * attemptRunner —— 「一次尝试」的执行原语（L3 阶段的 P2，2026-12-12）
 *
 * 三段，各管一件事：
 *  1. `runAttemptOnce`：**形状 → 发流**（`buildStepLlmRequest` + `client.streamMessage`）；
 *  2. `normalizeAttemptFrame`：**帧归一**（provider chunk → 正文 / 思考 / 忽略）；
 *  3. `buildAttemptResult`：**结果判定**（`tool_calls` / stopReason / usage）。
 *
 * **不做什么（P2 的边界，P3 才动）**：
 *  - **不拥有循环**：帧泵循环、重试 / 降级循环仍在各自链（`streamMessageAttempts` /
 *    `streamingLlm`）；本模块只给"一次"尝试的装配与判读；
 *  - 不判策略、不落事件、不写日志 —— 策略在 `./attemptPolicy`，观测点留在各链原位。
 *
 * 行为契约：帧归一与结果判定的口径必须与拆分前**逐字等价**（`typeof chunk === 'string'` /
 * `chunk?.type === 'thinking'` / `tool_calls` 非空），否则同一个响应在两条链里会被读成两种事实。
 */

import type {
  ChatMessage,
  ChatResponse,
  ThinkingProviderChunk,
  ToolDefinition,
} from '@modules/ai';
import { buildStepLlmRequest, hasStepToolCalls } from '../stepRequest';

/** 一次尝试的原始帧（两链共用同一 union，消除各自的判形写法） */
export type AttemptFrame =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; chunk: ThinkingProviderChunk }
  /** 既不是正文也不是思考（保持既有"整帧跳过"语义） */
  | { kind: 'ignore' };

/**
 * 帧归一：provider 的 chunk → 正文 / 思考 / 忽略。
 *
 * 判据与拆分前一致：字符串即正文；`type === 'thinking'` 即思考；其余整帧跳过。
 * 不在此处擦洗 / 打码 / 累积（那些是各链自己的逐帧副作用）。
 */
export function normalizeAttemptFrame(chunk: unknown): AttemptFrame {
  if (typeof chunk === 'string') return { kind: 'text', text: chunk };
  const typed = chunk as { type?: unknown } | null | undefined;
  if (typed?.type === 'thinking') {
    return { kind: 'thinking', chunk: chunk as ThinkingProviderChunk };
  }
  return { kind: 'ignore' };
}

/**
 * 结果判读所需的**最小结构面**。
 *
 * 为什么不直接用 `ChatResponse`：两条链的响应类型来自不同层（turn 侧是 session 消息模型的
 * `ChatResponse`，step 侧是 ai 契约的 `ChatResponse`），只有 `tool_calls` / `stop_reason` /
 * `usage` 三项在任何一侧都有意义。收窄到结构面后两链可共用同一判读，且不引入跨层类型依赖。
 */
export interface AttemptResponseLike {
  tool_calls?: readonly { id?: string }[] | null;
  stop_reason?: string;
  usage?: unknown;
}

/** 一次尝试的结果判读（两链共用，避免"一处加字段、另一处漏读"） */
export interface AttemptResult<TResponse extends AttemptResponseLike> {
  /** provider 最终响应（原引用；空响应时运行时可能为 `undefined`，调用方按既有口径处理） */
  response: TResponse;
  /** 本轮是否带工具调用（判据唯一：`tool_calls` 非空） */
  hasToolCalls: boolean;
  /** provider 的停止原因（截断重试判据的输入；缺省 ⇒ `undefined`） */
  stopReason: string | undefined;
  /** token 用量（缺省 ⇒ `undefined`，记账侧按"不记账"处理） */
  usage: TResponse['usage'] | undefined;
}

/**
 * 结果判定：响应 → 统一结论。
 *
 * **空响应不猜**：`undefined` / `null` 一律判为"无工具调用"，与拆分前
 * `hasStepToolCalls` 对空值的处理一致（CS02：不做内容启发式）。
 */
export function buildAttemptResult<TResponse extends AttemptResponseLike>(
  response: TResponse | null | undefined
): AttemptResult<TResponse> {
  return {
    response: response as TResponse,
    hasToolCalls: hasStepToolCalls(
      response as Parameters<typeof hasStepToolCalls>[0]
    ),
    stopReason: response?.stop_reason,
    usage: response?.usage,
  };
}

/**
 * 发起**一次**尝试：组装请求形状 → 交给 provider 流。
 *
 * `options` 与形状覆盖项合并（`overrides` 排在最后 ⇒ 覆盖同名键），与拆分前两链的展开顺序
 * 完全一致。返回的生成器**原样**交给调用方泵帧（帧循环仍在各链，P3 才合并）。
 */
export function runAttemptOnce<TOptions extends object>(input: {
  /** 只要求 `streamMessage` 这一面（turn 传 `ToolAwareClient`，step 传 `ToolLoopContext.activeClient`） */
  client: {
    streamMessage(
      messages: ChatMessage[],
      options?: TOptions
    ): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse>;
  };
  /** 本轮要发送的消息（循环内可能被替换，故按引用传递） */
  messages: readonly Record<string, unknown>[];
  maxTokens: number;
  signal?: AbortSignal;
  toolDefinitions?: readonly ToolDefinition[];
  /** 调用方的请求选项（展开在前，被形状覆盖项覆盖同名键） */
  options?: TOptions;
}): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse> {
  const step = buildStepLlmRequest({
    messages: input.messages,
    maxTokens: input.maxTokens,
    signal: input.signal,
    toolDefinitions: input.toolDefinitions,
  });
  // 两链的 `options` 静态类型不同（turn：`StreamMessageOptions`；step：`Record<string, unknown>`）⇒
  // 展开结果的静态类型是两个结构的交集；运行时仍是普通对象，交回调用方声明的 `TOptions`
  // （成员与顺序未变：`options` 在前、形状覆盖项在后）。
  const mergedOptions = {
    ...input.options,
    ...step.overrides,
  } as TOptions;
  return input.client.streamMessage(step.messages, mergedOptions);
}
