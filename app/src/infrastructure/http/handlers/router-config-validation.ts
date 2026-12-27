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
 * 智能路由配置更新校验（Issue #711）。
 *
 * 纯函数校验 `PUT /v1/router/config` 的 `config` patch：
 * 拒绝非法顶层值、未知字段、错误类型/枚举，避免污染运行时与 GlobalConfig。
 * 类型结构对齐 `ai/router/types.ts` 的 `RouterConfig`（仅取可选 patch 字段）。
 */
const TIERS = ['simple', 'medium', 'complex', 'reasoning'] as const;
type RouterTier = (typeof TIERS)[number];

export interface RouterConfigPatch {
  enabled?: boolean;
  defaultTier?: RouterTier;
  sessionSticky?: boolean;
  judge?: { provider: string; model: string; timeoutMs: number };
  tiers?: Partial<Record<RouterTier, { model: string; providerHint?: string }>>;
  fallback?: Array<{ provider: string; model: string }>;
  zeroUsageRetry?: { enabled: boolean; maxAttempts: number };
  transientRetry?: {
    enabled: boolean;
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
  stats?: { enabled: boolean };
}

export type RouterConfigValidationResult =
  | { ok: true; config: RouterConfigPatch }
  | { ok: false; message: string };

const KNOWN_KEYS = new Set([
  'enabled',
  'defaultTier',
  'sessionSticky',
  'judge',
  'tiers',
  'fallback',
  'zeroUsageRetry',
  'transientRetry',
  'stats',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message: string): RouterConfigValidationResult {
  return { ok: false, message };
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function validateRouterConfigPatch(
  value: unknown
): RouterConfigValidationResult {
  if (!isPlainObject(value)) {
    return fail('config 必须为对象');
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_KEYS.has(key)) {
      return fail(`未知配置字段: ${key}`);
    }
  }

  const config: RouterConfigPatch = {};

  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') {
      return fail('enabled 必须为布尔值');
    }
    config.enabled = value.enabled;
  }

  if ('defaultTier' in value) {
    if (
      typeof value.defaultTier !== 'string' ||
      !(TIERS as readonly string[]).includes(value.defaultTier)
    ) {
      return fail('defaultTier 必须为 simple|medium|complex|reasoning');
    }
    config.defaultTier = value.defaultTier as RouterTier;
  }

  if ('sessionSticky' in value) {
    if (typeof value.sessionSticky !== 'boolean') {
      return fail('sessionSticky 必须为布尔值');
    }
    config.sessionSticky = value.sessionSticky;
  }

  if ('judge' in value) {
    if (!isPlainObject(value.judge)) {
      return fail('judge 必须为对象');
    }
    const judge = value.judge;
    if (
      typeof judge.provider !== 'string' ||
      !judge.provider.trim() ||
      typeof judge.model !== 'string' ||
      !judge.model.trim()
    ) {
      return fail('judge.provider/model 必须为非空字符串');
    }
    if (
      typeof judge.timeoutMs !== 'number' ||
      !Number.isFinite(judge.timeoutMs) ||
      judge.timeoutMs <= 0
    ) {
      return fail('judge.timeoutMs 必须为有限正数');
    }
    config.judge = {
      provider: judge.provider,
      model: judge.model,
      timeoutMs: judge.timeoutMs,
    };
  }

  if ('tiers' in value) {
    if (!isPlainObject(value.tiers)) {
      return fail('tiers 必须为对象');
    }
    const tiers: NonNullable<RouterConfigPatch['tiers']> = {};
    for (const [tier, tierValue] of Object.entries(value.tiers)) {
      if (!(TIERS as readonly string[]).includes(tier)) {
        return fail(`未知档位: ${tier}`);
      }
      if (!isPlainObject(tierValue) || typeof tierValue.model !== 'string') {
        return fail(`tiers.${tier}.model 必须为字符串`);
      }
      if (
        tierValue.providerHint !== undefined &&
        typeof tierValue.providerHint !== 'string'
      ) {
        return fail(`tiers.${tier}.providerHint 必须为字符串`);
      }
      tiers[tier as RouterTier] = {
        model: tierValue.model,
        ...(typeof tierValue.providerHint === 'string'
          ? { providerHint: tierValue.providerHint }
          : {}),
      };
    }
    config.tiers = tiers;
  }

  if ('fallback' in value) {
    if (!Array.isArray(value.fallback)) {
      return fail('fallback 必须为数组');
    }
    const fallback: Array<{ provider: string; model: string }> = [];
    for (const [index, item] of value.fallback.entries()) {
      if (
        !isPlainObject(item) ||
        typeof item.provider !== 'string' ||
        typeof item.model !== 'string'
      ) {
        return fail(`fallback[${index}].provider/model 必须为字符串`);
      }
      fallback.push({ provider: item.provider, model: item.model });
    }
    config.fallback = fallback;
  }

  if ('zeroUsageRetry' in value) {
    const retry = value.zeroUsageRetry;
    if (
      !isPlainObject(retry) ||
      typeof retry.enabled !== 'boolean' ||
      !isNonNegativeNumber(retry.maxAttempts)
    ) {
      return fail('zeroUsageRetry 必须包含 enabled(boolean)/maxAttempts(>=0)');
    }
    config.zeroUsageRetry = {
      enabled: retry.enabled,
      maxAttempts: retry.maxAttempts,
    };
  }

  if ('transientRetry' in value) {
    const retry = value.transientRetry;
    if (
      !isPlainObject(retry) ||
      typeof retry.enabled !== 'boolean' ||
      !isNonNegativeNumber(retry.maxAttempts) ||
      !isNonNegativeNumber(retry.baseDelayMs) ||
      !isNonNegativeNumber(retry.maxDelayMs)
    ) {
      return fail(
        'transientRetry 必须包含 enabled(boolean)/maxAttempts/baseDelayMs/maxDelayMs(>=0)'
      );
    }
    config.transientRetry = {
      enabled: retry.enabled,
      maxAttempts: retry.maxAttempts,
      baseDelayMs: retry.baseDelayMs,
      maxDelayMs: retry.maxDelayMs,
    };
  }

  if ('stats' in value) {
    const stats = value.stats;
    if (!isPlainObject(stats) || typeof stats.enabled !== 'boolean') {
      return fail('stats 必须包含 enabled(boolean)');
    }
    config.stats = { enabled: stats.enabled };
  }

  return { ok: true, config };
}
