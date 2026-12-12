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
 * streamMessageAttempts —— turn 边界的**编排面**（S4 切分第 1 片；L3 P3 收薄）
 *
 * 历史：S4（2026-12-11）把 `streamMessageFlow.runStreamMessage` 的 `while (true)`
 * 尝试/重试循环整段外移到本文件的 `runStreamAttempts`，作为内层 async generator
 * （调用方 `yield*` 逐帧转发，chunk 顺序与心跳 / 落盘语义逐字不变）。
 *
 * **L3 P3（2026-12-12）**：按
 * `dev_docs/loop/循环体系简化与对标方案-20261211.md` §9.2 / §9.3 ——
 * 「这次尝试怎么重试」归 **step 原语**，「是否再开一轮」归 `ReActLoop` 六步门禁 ——
 * 尝试/重试循环整段再下移到 `chat/attempt/stepAttempt.ts#runStepAttempt`。本文件只留三件事：
 *
 * ```
 * 准备（策略 = preset: turn） → yield* runStepAttempt()（每轮：发流 → 帧泵 → 判定 → 重试 → 收口）
 *   → 终态提交（结果整形）
 * ```
 *
 * 为什么这样切：搬迁前 turn 边界文件**既持有循环又持有策略**，而重试判据（`planRetryStep`）
 * 与降级判据（`tryDegradeContext`）都在别处的纯函数里 ⇒ 同一件事三个 owner。搬迁后
 * 「一次尝试 + 它的重试」只有一个 owner（`stepAttempt`），turn 边界只剩编排，
 * 与 `streamMessageFlow` 的「零手写循环、只 `yield*` 委托」同一形态。
 *
 * **对外契约不变**（`streamMessageFlow` / `streamMessageFinalize` 的导入与字段零改动）：
 * 共享所有权对象（`StreamAttemptOwnership`）与追踪结构仍由本模块 re-export；
 * 结果字段与拆分前逐一相等（`hasToolCalls` 仍由**同一** `buildAttemptResult` 判定）。
 */

// L3 P4（2026-12-12）：预期中断判据（TTFB 等待期客户端中止不得记成失败，`INV-EC-O2`）
import { isAbortReason } from '@openliri/infra/error';
import { resolveAttemptPolicy } from '../attempt/attemptPolicy.js';
import { buildAttemptResult } from '../attempt/attemptRunner.js';
import {
  runStepAttempt,
  type StepAttemptInput,
  type StepAttemptOutcome,
} from '../attempt/stepAttempt.js';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';

// 所有权对象 / 追踪结构 / 唯一构造点：实现在 step 原语（跨 `try/finally` 共享的同一对象），
// 本模块 re-export ⇒ 调用方（`streamMessageFlow` / `streamMessageFinalize`）导入路径零改动。
export {
  createStreamOwnership,
  type StreamAttemptOwnership,
  type StreamAttemptTrace,
  type StreamTurnTrace,
} from '../attempt/stepAttempt.js';

/** turn 边界入参（= step 原语入参去掉策略：策略由本边界按 preset 解析） */
export type StreamAttemptsInput = Omit<StepAttemptInput, 'policy'>;

export interface StreamAttemptsResult extends StepAttemptOutcome {
  /** L3（2026-12-12）：本轮是否带 tool_calls（单一 step 原语判定，调用方不再各写一遍） */
  hasToolCalls: boolean;
}

/** 准备 → 每轮 step 尝试 → 终态提交（turn 边界不再持有任何手写循环） */
export async function* runStreamAttempts(
  input: StreamAttemptsInput
): AsyncGenerator<ChatStreamChunk, StreamAttemptsResult, unknown> {
  // 准备：turn 链的策略（TTFB 300s / 允许上下文降级 / 3 次截断重试 64K / 不做瞬态重试）
  const policy = resolveAttemptPolicy('turn');
  // step 原语：尝试 + 其重试（循环在那边），逐帧 `yield*` 转发
  const outcome = yield* runStepAttempt({ ...input, policy });
  // 终态提交：结果整形（不重新判定任何分支）
  return {
    ...outcome,
    hasToolCalls: buildAttemptResult(outcome.finalResponse).hasToolCalls,
  };
}

/**
 * `runStreamAttempts` 的**异常穿透**包装（L3，2026-12-12；`INV-EC-O6`）
 *
 * 只做一件事：**非预期**异常逃出尝试循环时置 `ownership.attempt.threw` 再原样抛出 ——
 * 收尾（`finalizeStreamFlow`）据此把悬空尝试归因为 `error`；客户端中止则归因为 `aborted`
 * （`INV-EC-O2`：不把被中止记成失败）。
 *
 * **为什么中止要单独判**（P4，2026-12-12）：客户端中止有两条穿透路径 ——
 *  ① 生成器被消费方 `.return()` 关闭（不抛异常）；
 *  ② **首块前**中止（TTFB 等待块在 chunk 泵的 `try` **之外**，异常从那里直接穿透）。
 * 路径②若一律置 `threw`，收尾就把"被中止"记成 `error`。判据复用 `isAbortReason`
 * （不新写字符串匹配，CS02）；中止不置位 ⇒ 收尾补写 `aborted`。
 *
 * 为什么包装放在本模块而不是调用方：`streamMessageFlow.runStreamMessage` 受函数行数棘轮
 * 约束（`function-size-baseline.json`，只允许缩小）⇒ 调用方保持单行 `yield*` 委托。
 */
export async function* runStreamAttemptsTracked(
  input: StreamAttemptsInput
): AsyncGenerator<ChatStreamChunk, StreamAttemptsResult, unknown> {
  try {
    return yield* runStreamAttempts(input);
  } catch (err) {
    // 预期中断不是失败：不收口（`request/end` 已由 step 内或收尾补写），也不标 error
    if (!isAbortReason(err)) input.ownership.attempt.threw = true;
    throw err;
  }
}
