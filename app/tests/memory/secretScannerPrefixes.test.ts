// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * U-27（2026-10-17）：新增 OpenAI 项目键 / Anthropic 键前缀识别。
 */
import { describe, it, expect } from 'bun:test';
import {
  redactSecretsFully,
  scanForSecrets,
} from '@openliri/infra/memory/scanners/MemorySecretScanner';

describe('MemorySecretScanner 新前缀', () => {
  it('识别 sk-proj- 项目键', () => {
    const key = `sk-proj-${'A'.repeat(40)}`;
    expect(
      scanForSecrets(`key=${key}`).some(
        (m) => m.ruleId === 'openai-project-key'
      )
    ).toBe(true);
  });

  it('识别 sk-svcacct- 服务账号键', () => {
    const key = `sk-svcacct-${'B'.repeat(40)}`;
    expect(
      scanForSecrets(`key=${key}`).some(
        (m) => m.ruleId === 'openai-project-key'
      )
    ).toBe(true);
  });

  it('识别 sk-ant- Anthropic 键', () => {
    const key = `sk-ant-api03-${'C'.repeat(40)}`;
    expect(
      scanForSecrets(`key=${key}`).some((m) => m.ruleId === 'anthropic-api-key')
    ).toBe(true);
  });

  it('普通文本不误报', () => {
    expect(scanForSecrets('sk-proj 不是密钥')).toEqual([]);
  });

  // 2026-12-05（事故 session_mxa7h10r0a91d1ba17）：credentials.json 的键值型能力凭据
  it('识别 claim_url / verification_code / refresh_token', () => {
    const json = JSON.stringify({
      claim_url: 'https://example.com/claim?token=abc',
      verification_code: 'A1B2-C3D4',
      refresh_token: 'rt_0123456789abcdef',
    });
    const ids = scanForSecrets(json).map((match) => match.ruleId);
    expect(ids).toContain('claim-credential');
    expect(ids).toContain('verification-code');
    expect(ids).toContain('refresh-token');
  });

  it('redactSecretsFully 移除这些字段值（落盘/回灌同源）', () => {
    const json = JSON.stringify({
      claim_url: 'https://example.com/claim?token=abc',
      verification_code: 'A1B2-C3D4',
      refresh_token: 'rt_0123456789abcdef',
    });
    const result = redactSecretsFully(json);
    expect(result.hit).toBe(true);
    expect(result.text).not.toContain('A1B2-C3D4');
    expect(result.text).not.toContain('example.com/claim');
    expect(result.text).not.toContain('rt_0123456789abcdef');
  });
});
