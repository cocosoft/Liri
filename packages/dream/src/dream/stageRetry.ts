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
 * Dream 阶段级可重入重试（2026-12-03，P1-2 延伸）
 *
 * 背景：Dream 五阶段会逐步落盘，**整周期重跑**有重复写风险，因此此前只做失败分类、
 * 不重试。本模块把重试收敛到**阶段**：只重跑失败阶段，已成功阶段不再执行；
 * 写阶段由 `DreamTransaction` 保证失败回滚，因此重试是幂等的。
 *
 * 纪律：
 * - 失败分类与退避**复用** `@openliri/infra/system/retry`（与 cron / selfWake 同一套）；
 * - 周期内重试必须有界：退避按共享曲线，但**封顶**到 `DREAM_STAGE_MAX_DELAY_MS`
 *   （避免一个阶段把整轮 120s 周期预算吃完）；跨轮调度仍走各循环自己的退避；
 * - `permanent`（含 SOUL/USER 乐观锁冲突）不重试；
 * - 纯逻辑，无 IO；`sleep` 可注入，便于单测。
 */

import {
  classifyFailure,
  retryDelayForFailure,
  type FailureClass,
} from '@openliri/infra/system/retry';

/** 单个阶段最多尝试次数（含首次） */
export const DREAM_STAGE_MAX_ATTEMPTS = 3;
/** 阶段内退避上限（毫秒）：保留曲线形状，但不吃满整轮周期预算 */
export const DREAM_STAGE_MAX_DELAY_MS = 5_000;

/** SOUL/USER 乐观锁冲突：用户已手动编辑，重试只会再次冲突 ⇒ 永久失败 */
const PERMANENT_WRITE_CODES = new Set([
  'DREAM_SOUL_CONFLICT',
  'DREAM_USER_CONFLICT',
]);

export interface StageFailureInfo {
  stage: string;
  /** 第几次尝试失败（从 1 开始） */
  attempt: number;
  failureClass: FailureClass;
  /** 本次失败后计划等待的毫秒数；`null` = 不重试 */
  delayMs: number | null;
  error: unknown;
}

export interface StageRetryOptions<T> {
  /** 阶段标识（用于日志 / 台账；可细化到子操作，如 `index.knowledgeRain`） */
  stage: string;
  /** 执行器；`attempt` 从 1 开始，便于执行器复位本阶段状态 */
  executor: (attempt: number) => Promise<T>;
  maxAttempts?: number;
  /** 阶段内退避上限（毫秒） */
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 额外覆盖：返回 false 表示不要重试（例如乐观锁冲突） */
  shouldRetry?: (
    error: unknown,
    failureClass: FailureClass,
    attempt: number
  ) => boolean;
  onFailure?: (info: StageFailureInfo) => void;
}

export type StageRetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | {
      ok: false;
      error: unknown;
      attempts: number;
      failureClass: FailureClass;
    };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 运行一个阶段，失败时按统一分类做有界重试。
 *
 * 返回结果而不是抛错：调用方据此区分「阶段成功」与「重试耗尽」，
 * 并保留真实尝试次数用于台账。
 */
export async function runStageWithRetry<T>(
  options: StageRetryOptions<T>
): Promise<StageRetryResult<T>> {
  const maxAttempts = Math.max(
    1,
    options.maxAttempts ?? DREAM_STAGE_MAX_ATTEMPTS
  );
  const maxDelayMs = Math.max(
    0,
    options.maxDelayMs ?? DREAM_STAGE_MAX_DELAY_MS
  );
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const value = await options.executor(attempt);
      return { ok: true, value, attempts: attempt };
    } catch (error) {
      const failureClass = classifyFailure(error);
      const rawDelay = retryDelayForFailure(error, attempt, failureClass);
      const delayMs = rawDelay === null ? null : Math.min(rawDelay, maxDelayMs);
      options.onFailure?.({
        stage: options.stage,
        attempt,
        failureClass,
        delayMs,
        error,
      });

      const canRetry =
        attempt < maxAttempts &&
        delayMs !== null &&
        (options.shouldRetry?.(error, failureClass, attempt) ?? true);
      if (!canRetry) {
        return { ok: false, error, attempts: attempt, failureClass };
      }

      await sleep(delayMs);
    }
  }

  // 循环必然在 attempt === maxAttempts 时返回；此分支仅为类型完整性。
  return {
    ok: false,
    error: new Error(`阶段 ${options.stage} 重试耗尽`),
    attempts: maxAttempts,
    failureClass: 'transient',
  };
}

/**
 * 写阶段的**永久失败**判定：SOUL/USER 乐观锁冲突不重试。
 *
 * `DreamTransaction.run` 会把内层错误包成 `DREAM_TX_FAILED`，因此优先读
 * `context.causeCode`（由事务包装时保留），再退回错误自身的 `code`。
 */
export function isPermanentDreamWriteFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as {
    code?: unknown;
    context?: { causeCode?: unknown };
  };
  const causeCode =
    typeof e.context?.causeCode === 'string'
      ? e.context.causeCode
      : typeof e.code === 'string'
        ? e.code
        : '';
  return PERMANENT_WRITE_CODES.has(causeCode);
}
