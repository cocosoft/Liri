/**
 * 统一失败分类 / 退避（P1-2，2026-12-03）
 *
 * 锁定：结构化 code/status 优先；permanent 不重试；rate_limit 比 transient 退避更久；
 * 退避按指数增长且封顶。
 */
import { describe, expect, it } from 'bun:test';

import {
  FAILURE_BACKOFF_MAX_MS,
  FAILURE_RATE_LIMIT_BACKOFF_BASE_MS,
  FAILURE_TRANSIENT_BACKOFF_BASE_MS,
  classifyFailure,
  exponentialBackoffDelay,
  retryDelayForFailure,
} from '@openliri/infra/system/retry';

describe('classifyFailure', () => {
  it('429 / rate limit 文案 ⇒ rate_limit', () => {
    expect(classifyFailure({ status: 429 })).toBe('rate_limit');
    expect(classifyFailure({ code: 'RATE_LIMITED' })).toBe('rate_limit');
    expect(classifyFailure(new Error('Too Many Requests'))).toBe('rate_limit');
    expect(classifyFailure(new Error('rate limit exceeded'))).toBe(
      'rate_limit'
    );
  });

  it('网络 / 5xx / 超时 ⇒ transient', () => {
    expect(classifyFailure({ code: 'ECONNRESET' })).toBe('transient');
    expect(classifyFailure({ status: 503 })).toBe('transient');
    expect(classifyFailure(new Error('request timeout'))).toBe('transient');
  });

  it('鉴权 / 参数 / 中止 ⇒ permanent', () => {
    expect(classifyFailure({ status: 401 })).toBe('permanent');
    expect(classifyFailure({ status: 403 })).toBe('permanent');
    expect(classifyFailure({ status: 404 })).toBe('permanent');
    expect(classifyFailure({ status: 400 })).toBe('permanent');
    expect(classifyFailure({ status: 422 })).toBe('permanent');
    expect(classifyFailure({ code: 'PERMISSION_DENIED' })).toBe('permanent');
    expect(classifyFailure({ code: 'NOT_FOUND' })).toBe('permanent');
    expect(classifyFailure({ name: 'AbortError' })).toBe('permanent');
  });

  it('statusCode 字段与 408 超时（结构化状态优先于文本）', () => {
    expect(classifyFailure({ statusCode: 503 })).toBe('transient');
    expect(classifyFailure({ statusCode: 429 })).toBe('rate_limit');
    expect(classifyFailure({ status: 408 })).toBe('transient');
  });

  it('无结构化字段时按文案兜底（含权限 / 网络）', () => {
    expect(classifyFailure('request timeout')).toBe('transient');
    expect(classifyFailure('permission denied')).toBe('permanent');
    expect(classifyFailure('unauthorized access')).toBe('permanent');
    expect(classifyFailure('network unreachable')).toBe('transient');
    // 非 Error 非对象 ⇒ 按未知处理，默认有界重试
    expect(classifyFailure(42)).toBe('transient');
  });

  it('未知错误默认 transient（有界重试优先于直接放弃）', () => {
    expect(classifyFailure(new Error('boom'))).toBe('transient');
    expect(classifyFailure(undefined)).toBe('transient');
  });
});

describe('retryDelayForFailure / exponentialBackoffDelay', () => {
  it('permanent ⇒ null（不重试）', () => {
    expect(retryDelayForFailure({ status: 403 }, 1)).toBeNull();
  });

  it('transient 指数增长并封顶', () => {
    const first = retryDelayForFailure({ status: 503 }, 1);
    const second = retryDelayForFailure({ status: 503 }, 2);
    const capped = retryDelayForFailure({ status: 503 }, 20);
    expect(first).toBeGreaterThan(0);
    expect(second!).toBeGreaterThan(first!);
    expect(capped).toBe(FAILURE_BACKOFF_MAX_MS);
  });

  it('rate_limit 首退避不短于 transient', () => {
    const transient = retryDelayForFailure({ status: 503 }, 1);
    const rateLimited = retryDelayForFailure({ status: 429 }, 1);
    expect(rateLimited!).toBeGreaterThanOrEqual(transient!);
  });

  it('指数退避公式（attempt 从 1 起）', () => {
    expect(exponentialBackoffDelay(1, 1000, 10_000)).toBe(1000);
    expect(exponentialBackoffDelay(2, 1000, 10_000)).toBe(2000);
    expect(exponentialBackoffDelay(4, 1000, 10_000)).toBe(8000);
    expect(exponentialBackoffDelay(5, 1000, 10_000)).toBe(10_000);
  });

  it('attempt ≤ 0 按首次失败处理（不产生负指数）', () => {
    expect(exponentialBackoffDelay(0, 1000, 10_000)).toBe(1000);
    expect(exponentialBackoffDelay(-3, 1000, 10_000)).toBe(1000);
  });

  it('显式传入 permanent 分类 ⇒ 即使错误本身像 transient 也不重试', () => {
    expect(retryDelayForFailure({ status: 503 }, 1, 'permanent')).toBeNull();
    expect(
      retryDelayForFailure(new Error('network'), 1, 'permanent')
    ).toBeNull();
  });

  it('rate_limit 的基数高于 transient（同 attempt 下）', () => {
    expect(FAILURE_RATE_LIMIT_BACKOFF_BASE_MS).toBe(
      FAILURE_TRANSIENT_BACKOFF_BASE_MS * 2
    );
    expect(retryDelayForFailure({ status: 503 }, 1)).toBe(
      FAILURE_TRANSIENT_BACKOFF_BASE_MS
    );
    expect(retryDelayForFailure({ status: 429 }, 1)).toBe(
      FAILURE_RATE_LIMIT_BACKOFF_BASE_MS
    );
  });
});
