/**
 * 统一失败分类与退避（P1-2，2026-12-03）
 *
 * 方案：`dev_docs/20261203/Agent与循环优化方案-20261203.md` §5 P1-2。
 *
 * 背景：此前每个循环各自决定"要不要重试 / 等多久"（EffectQueue 指数退避、
 * SelfWake 固定 3 次、Cron 只累计 consecutiveErrors、Dream 只超时）。本模块给出
 * **一份纯函数**：失败 → `transient | rate_limit | permanent` → 退避毫秒（或 null 不重试）。
 *
 * 纪律：
 * - 纯函数、无 IO、不依赖业务域；
 * - 判断基于结构化字段（`code` / `status` / `name`）优先，文本兜底只作提示；
 * - 不可重试（`permanent`）返回 `null`，调用方不得继续排队。
 */

import {
  FAILURE_BACKOFF_MAX_MS as BACKOFF_MAX_MS,
  FAILURE_RATE_LIMIT_BACKOFF_BASE_MS,
  FAILURE_TRANSIENT_BACKOFF_BASE_MS,
} from '@openliri/infra/constants';

export const FAILURE_CLASSES = [
  'transient',
  'rate_limit',
  'permanent',
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** 退避参数（单一时长事实源在 `@openliri/infra/constants`；此处只再导出） */
export {
  FAILURE_BACKOFF_MAX_MS,
  FAILURE_RATE_LIMIT_BACKOFF_BASE_MS,
  FAILURE_TRANSIENT_BACKOFF_BASE_MS,
} from '@openliri/infra/constants';

/** 指数退避（attempt 从 1 开始；上限封顶） */
export function exponentialBackoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number
): number {
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  return Math.min(baseMs * Math.pow(2, exponent), maxMs);
}

interface ErrorLike {
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  name?: unknown;
  message?: unknown;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const RATE_LIMIT_CODES = new Set([
  'RATE_LIMITED',
  'RATE_LIMIT_EXCEEDED',
  'TOO_MANY_REQUESTS',
]);

const PERMANENT_CODES = new Set([
  'INVALID_ARGUMENT',
  'VALIDATION_ERROR',
  'PERMISSION_DENIED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
]);

/**
 * 归类一次失败。
 *
 * 优先级：结构化 code/status → Error.name（AbortError）→ 文本兜底 → 默认 transient。
 */
export function classifyFailure(error: unknown): FailureClass {
  const e: ErrorLike =
    typeof error === 'object' && error !== null
      ? (error as ErrorLike)
      : { message: error };

  const code = readString(e.code).toUpperCase();
  const status =
    readNumber(e.status) ?? readNumber(e.statusCode) ?? /* 无结构化状态 */ null;
  const name = readString(e.name);
  const message = readString(e.message).toLowerCase();

  if (RATE_LIMIT_CODES.has(code) || status === 429) return 'rate_limit';
  if (PERMANENT_CODES.has(code)) return 'permanent';
  if (status !== null) {
    if (status === 401 || status === 403 || status === 404) return 'permanent';
    if (status === 400 || status === 422) return 'permanent';
    if (status === 408 || status === 429) return 'transient';
    if (status >= 500) return 'transient';
  }
  if (name === 'AbortError') return 'permanent';
  if (TRANSIENT_CODES.has(code)) return 'transient';

  if (
    message.includes('rate limit') ||
    message.includes('too many requests') ||
    message.includes('429')
  ) {
    return 'rate_limit';
  }
  if (
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnreset') ||
    message.includes('network')
  ) {
    return 'transient';
  }
  if (
    message.includes('permission denied') ||
    message.includes('unauthorized') ||
    message.includes('forbidden') ||
    message.includes('invalid argument')
  ) {
    return 'permanent';
  }

  return 'transient';
}

/**
 * 本次失败后的退避毫秒；`null` = **不应重试**。
 *
 * @param attempt 已失败次数（首次失败传 1）
 */
export function retryDelayForFailure(
  error: unknown,
  attempt: number,
  failureClass: FailureClass = classifyFailure(error)
): number | null {
  if (failureClass === 'permanent') return null;
  const base =
    failureClass === 'rate_limit'
      ? FAILURE_RATE_LIMIT_BACKOFF_BASE_MS
      : FAILURE_TRANSIENT_BACKOFF_BASE_MS;
  return exponentialBackoffDelay(attempt, base, BACKOFF_MAX_MS);
}
