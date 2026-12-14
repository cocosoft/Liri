/**
 * B1+：渠道 DM 策略兜底开关测试（默认 allowlist；兼容期显式覆盖）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  DEFAULT_DM_POLICY_FALLBACK,
  resolveChannelDmPolicy,
  resolveDmPolicyFallback,
} from '@modules/channels/dmPolicyFallback';
import type { DmPolicy } from '@modules/channels/types';

afterEach(() => {
  delete process.env.LIRI_DM_POLICY_FALLBACK;
});

describe('B1+ 渠道 DM 策略兜底（dmPolicyFallback）', () => {
  it('缺省 ⇒ allowlist（不再 open）', () => {
    expect(DEFAULT_DM_POLICY_FALLBACK).toBe('allowlist');
    expect(resolveDmPolicyFallback()).toBe('allowlist');
  });

  it('兼容期显式 LIRI_DM_POLICY_FALLBACK 可覆盖；非法值回落 allowlist', () => {
    process.env.LIRI_DM_POLICY_FALLBACK = 'open';
    expect(resolveDmPolicyFallback()).toBe('open');

    process.env.LIRI_DM_POLICY_FALLBACK = 'pairing';
    expect(resolveDmPolicyFallback()).toBe('pairing');

    process.env.LIRI_DM_POLICY_FALLBACK = 'nonsense';
    expect(resolveDmPolicyFallback()).toBe('allowlist');
  });

  it('插件显式 security.dmPolicy 优先于兜底开关', () => {
    process.env.LIRI_DM_POLICY_FALLBACK = 'allowlist';
    const explicit: { security?: { dmPolicy?: DmPolicy } } = {
      security: { dmPolicy: 'pairing' },
    };
    expect(resolveChannelDmPolicy(explicit)).toBe('pairing');
    expect(resolveChannelDmPolicy({})).toBe('allowlist');
  });
});
