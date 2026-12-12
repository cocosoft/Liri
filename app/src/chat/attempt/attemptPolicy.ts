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
 * attemptPolicy —— 「一次尝试」的策略契约（L3 阶段的 P1，2026-12-12）
 *
 * **背景**：同一件"尝试"在两条链里各有各的字面量 ——
 *  1. turn 链（`attempt/stepAttempt.ts`；策略由 `orchestrator/streamMessageAttempts.ts` 解析）：
 *     TTFB 硬超时 / 上下文溢出降级 / max_tokens 截断重试次数与预算上限；
 *  2. step（`streamingLlm.ts`）：工具轮输出预算（缺省值 / 上限）/ 瞬态错误转非流式重试。
 *
 * 参数散在各自函数体里 ⇒ 读者只能靠读实现回答"这条链允不允许降级""上限是多少"。
 *
 * **本模块只做一件事**：把**策略参数**收成显式契约（`AttemptPolicy`）+ 按 preset 解析
 * （`resolveAttemptPolicy`）。**判据与动作仍留在各自 owner**
 * （`planRetryStep` / `decideTruncationStep` / `tryDegradeContext` / `errorRecovery`）——
 * 本模块不发起请求、不判定分支、不落事件。
 *
 * **P1 的边界（行为逐字不变）**：两条链改为**读**本契约，取值与改动前的字面量一一相等
 * （来源见 `dev_docs/loop/循环体系简化与对标方案-20261211.md` §9.2 / §9.3）。
 */

import type { MaxOutputRetryConfig } from '@modules/ai';

/** 尝试链的两个 owner（preset 即"哪条链"） */
export type AttemptPreset = 'turn' | 'step';

/**
 * 输出截断（max_tokens）重试策略。
 *
 * 复用 `MaxOutputRetryHandler` 的配置形状（去掉 `initialMaxTokens` —— 它是每次调用的入参，
 * 不是策略），避免另立一套字段名（CS01）。
 */
export type AttemptMaxOutputPolicy = Omit<
  MaxOutputRetryConfig,
  'initialMaxTokens'
>;

/** 一次尝试的策略契约（**只读**：调用方按其取值，不就地改写） */
export interface AttemptPolicy {
  /**
   * 首块（TTFB）硬超时，ms。
   *
   * `0` ⇒ **不自己做首块超时**（step 链不竞速首块，等待由 provider / 上游 abort 控制）。
   */
  firstChunkTimeoutMs: number;
  /** 是否允许「上下文溢出 → 降窗口重试」 */
  allowContextDegrade: boolean;
  /** 输出截断重试：次数上限 + 预算上限（`maxRetries: 0` ⇒ 该链不做截断重试） */
  maxOutput: AttemptMaxOutputPolicy;
  /** 输出预算缺省值（调用方未给 `maxTokens` 时的起点） */
  defaultMaxTokens: number;
  /** 瞬态错误（网络 / 限流 / 超时）是否转**非流式**重试 1 次 */
  transientRetry: boolean;
}

/**
 * preset → 策略（取值 = 改动前两条链的实际字面量，逐字相等）。
 *
 * | 维度 | turn | step |
 * |---|---|---|
 * | 首块超时 | 300s（可经 `TTFB_MAX_WAIT_MS` 覆盖） | 不竞速 |
 * | 上下文降级 | 允许 | 不允许（由 turn 级预算兜住） |
 * | 截断重试 | 3 次 / 上限 64K | 无（仅续接放大） |
 * | 瞬态重试 | 无（交上层） | 转非流式 1 次 |
 */
const PRESETS: Record<AttemptPreset, AttemptPolicy> = {
  turn: {
    firstChunkTimeoutMs: 300_000,
    allowContextDegrade: true,
    maxOutput: { maxRetries: 3, maxOutputLimit: 64_000 },
    defaultMaxTokens: 4_096,
    transientRetry: false,
  },
  step: {
    firstChunkTimeoutMs: 0,
    allowContextDegrade: false,
    maxOutput: { maxRetries: 0, maxOutputLimit: 64_000 },
    defaultMaxTokens: 4_096,
    transientRetry: true,
  },
};

/**
 * 按 preset 取策略（纯查表；返回**同一份**只读对象 —— 调用方只读，不得就地修改）。
 */
export function resolveAttemptPolicy(preset: AttemptPreset): AttemptPolicy {
  return PRESETS[preset];
}
