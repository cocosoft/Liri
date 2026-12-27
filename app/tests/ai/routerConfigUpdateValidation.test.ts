// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #711：PUT /v1/router/config 请求体与字段类型必须严格校验，
 * 非法请求在触碰运行时/持久化前返回 400。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validateRouterConfigPatch } from '../../src/infrastructure/http/handlers/router-config-validation.js';

describe('validateRouterConfigPatch（Issue #711）', () => {
  it('非法顶层值返回 ok:false', () => {
    for (const value of [null, undefined, [], 'x', 123, true]) {
      expect(validateRouterConfigPatch(value).ok).toBe(false);
    }
  });

  it('非法字段类型/枚举/shape 返回 ok:false', () => {
    expect(validateRouterConfigPatch({ enabled: 'false' }).ok).toBe(false);
    expect(validateRouterConfigPatch({ defaultTier: 'bogus' }).ok).toBe(false);
    expect(validateRouterConfigPatch({ sessionSticky: 'no' }).ok).toBe(false);
    expect(validateRouterConfigPatch({ judge: { provider: 'p' } }).ok).toBe(
      false
    );
    expect(
      validateRouterConfigPatch({ fallback: [{ provider: 'p' }] }).ok
    ).toBe(false);
    expect(validateRouterConfigPatch({ foo: 1 }).ok).toBe(false);
  });

  it('合法部分更新精确透传已知字段', () => {
    const result = validateRouterConfigPatch({
      enabled: true,
      defaultTier: 'complex',
      sessionSticky: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config).toEqual({
        enabled: true,
        defaultTier: 'complex',
        sessionSticky: false,
      });
    }
  });

  it('合法完整配置（tiers/judge/fallback/retry/stats）校验通过', () => {
    const input = {
      enabled: true,
      defaultTier: 'medium',
      sessionSticky: true,
      tiers: {
        simple: { model: 'm-simple', providerHint: '' },
        medium: { model: 'm-medium' },
      },
      judge: { provider: 'p', model: 'judge-model', timeoutMs: 1000 },
      fallback: [{ provider: 'p2', model: 'm2' }],
      zeroUsageRetry: { enabled: true, maxAttempts: 2 },
      transientRetry: {
        enabled: true,
        maxAttempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 100,
      },
      stats: { enabled: true },
    };
    const result = validateRouterConfigPatch(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config).toEqual(input);
    }
  });

  it('handler 接线：校验失败在 router.updateConfig 之前返回 400', () => {
    const src = readFileSync(
      new URL(
        '../../src/infrastructure/http/handlers/config-handlers.ts',
        import.meta.url
      ),
      'utf8'
    );
    const start = src.indexOf('export async function handleRouterUpdateConfig');
    const end = src.indexOf('// ========== 统一设置端点', start);
    const block = src.slice(start, end);
    const validateAt = block.indexOf('validateRouterConfigPatch(');
    const updateAt = block.indexOf('router.updateConfig(');
    expect(validateAt).toBeGreaterThan(-1);
    expect(updateAt).toBeGreaterThan(validateAt);
    expect(block).toContain('invalid_json');
    expect(block).toContain('invalid_config');
  });
});
