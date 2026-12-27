/**
 * LoginAttemptLimiter 单元测试（issue #224）
 */
import { describe, expect, it } from 'bun:test';
import { LoginAttemptLimiter } from '../../src/infrastructure/http/auth/LoginAttemptLimiter.js';

describe('LoginAttemptLimiter（issue #224）', () => {
  it('达到阈值后阻塞、block 到期恢复', () => {
    const limiter = new LoginAttemptLimiter({
      maxFailures: 5,
      windowMs: 1000,
      blockMs: 2000,
    });
    const t = 10_000;
    for (let i = 0; i < 4; i++) {
      expect(limiter.recordFailure('k', t + i).blocked).toBe(false);
    }
    const blocked = limiter.recordFailure('k', t + 4);
    expect(blocked.blocked).toBe(true);
    expect(blocked.retryAfterMs).toBe(2000);

    const still = limiter.check('k', t + 1000);
    expect(still.blocked).toBe(true);
    expect(still.retryAfterMs).toBe(1004);

    expect(limiter.check('k', t + 4 + 2000).blocked).toBe(false);
  });

  it('窗口外的历史失败不累计', () => {
    const limiter = new LoginAttemptLimiter({
      maxFailures: 2,
      windowMs: 1000,
      blockMs: 1000,
    });
    expect(limiter.recordFailure('w', 0).blocked).toBe(false);
    expect(limiter.recordFailure('w', 1001).blocked).toBe(false);
    expect(limiter.recordFailure('w', 1002).blocked).toBe(true);
  });

  it('reset 清除失败记录', () => {
    const limiter = new LoginAttemptLimiter({
      maxFailures: 2,
      windowMs: 1000,
      blockMs: 1000,
    });
    expect(limiter.recordFailure('r', 0).blocked).toBe(false);
    limiter.reset('r');
    expect(limiter.recordFailure('r', 1).blocked).toBe(false);
    expect(limiter.recordFailure('r', 2).blocked).toBe(true);
  });

  it('maxKeys 上限淘汰最早 key，避免内存无限增长', () => {
    const limiter = new LoginAttemptLimiter({
      maxFailures: 1,
      windowMs: 1000,
      blockMs: 1000,
      maxKeys: 2,
    });
    expect(limiter.recordFailure('a', 0).blocked).toBe(true);
    expect(limiter.recordFailure('b', 0).blocked).toBe(true);
    expect(limiter.recordFailure('c', 0).blocked).toBe(true);
    expect(limiter.check('a', 0).blocked).toBe(false);
    expect(limiter.check('b', 0).blocked).toBe(true);
    expect(limiter.check('c', 0).blocked).toBe(true);
  });
});
