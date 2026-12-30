/**
 * 登录失败限流器（issue #224）
 *
 * 按 username + 客户端地址维护滑动窗口失败时间戳，达到阈值后临时锁定。
 * 纯内存状态（进程级限流）；惰性清理过期项并限制 key 数量避免内存无限增长。
 */

import {
  LOGIN_ATTEMPT_BLOCK_MS,
  LOGIN_ATTEMPT_WINDOW_MS,
} from '@openliri/infra/constants';

export interface LoginAttemptLimiterOptions {
  /** 窗口内允许的最大失败次数，默认 5 */
  maxFailures?: number;
  /** 失败计数滑动窗口（ms），默认 5 分钟 */
  windowMs?: number;
  /** 达到阈值后的锁定时长（ms），默认 5 分钟 */
  blockMs?: number;
  /** Map key 上限（超出时淘汰最早插入的 key），默认 10000 */
  maxKeys?: number;
}

export interface LoginAttemptState {
  blocked: boolean;
  retryAfterMs: number;
}

interface LimiterEntry {
  failures: number[];
  blockedUntil: number;
}

const LOGIN_MAX_FAILURES = 5;
const LOGIN_MAX_KEYS = 10000;

export class LoginAttemptLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly blockMs: number;
  private readonly maxKeys: number;
  private readonly entries = new Map<string, LimiterEntry>();

  constructor(options: LoginAttemptLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? LOGIN_MAX_FAILURES;
    this.windowMs = options.windowMs ?? LOGIN_ATTEMPT_WINDOW_MS;
    this.blockMs = options.blockMs ?? LOGIN_ATTEMPT_BLOCK_MS;
    this.maxKeys = options.maxKeys ?? LOGIN_MAX_KEYS;
  }

  check(key: string, now: number = Date.now()): LoginAttemptState {
    this.prune(now);
    const entry = this.entries.get(key);
    if (!entry) return { blocked: false, retryAfterMs: 0 };
    if (entry.blockedUntil > now) {
      return { blocked: true, retryAfterMs: entry.blockedUntil - now };
    }
    return { blocked: false, retryAfterMs: 0 };
  }

  recordFailure(key: string, now: number = Date.now()): LoginAttemptState {
    this.prune(now);
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.maxKeys) {
        // #2078：优先淘汰最早的非锁定条目，绝不淘汰仍处于锁定状态的条目
        let evictKey: string | undefined;
        for (const [candidateKey, candidate] of this.entries) {
          if (candidate.blockedUntil <= now) {
            evictKey = candidateKey;
            break;
          }
        }
        if (evictKey === undefined) {
          return this.check(key, now);
        }
        this.entries.delete(evictKey);
      }
      entry = { failures: [], blockedUntil: 0 };
      this.entries.set(key, entry);
    }
    const cutoff = now - this.windowMs;
    entry.failures = entry.failures.filter((ts) => ts > cutoff);
    entry.failures.push(now);
    if (entry.failures.length >= this.maxFailures) {
      entry.blockedUntil = now + this.blockMs;
    }
    return this.check(key, now);
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** 清理已到期锁定和窗口外无近期失败的条目 */
  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [key, entry] of this.entries) {
      if (entry.blockedUntil > 0) {
        if (entry.blockedUntil <= now) this.entries.delete(key);
        continue;
      }
      const last = entry.failures[entry.failures.length - 1];
      if (last === undefined || last <= cutoff) this.entries.delete(key);
    }
  }
}

/** 进程级登录失败限流单例 */
export const loginAttemptLimiter = new LoginAttemptLimiter();

/** 测试清理入口 */
export function resetLoginAttemptLimiterForTest(): void {
  loginAttemptLimiter.clear();
}
