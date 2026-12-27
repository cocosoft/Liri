// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GitHub #93：PEM 私钥必须是**整块**识别/脱敏。
 *
 * 旧规则只匹配 `-----BEGIN ... PRIVATE KEY-----` 头行 ⇒ 正文（密钥材料）与 END 行
 * 原样留在脱敏文本里；这里锁住整块移除。
 */
import { describe, expect, it } from 'bun:test';
import {
  redactSecretsFully,
  sanitizeSecrets,
  scanForSecrets,
} from '@openliri/infra/memory/scanners/MemorySecretScanner';

const KEY_BODY = 'MIIEexampleSecretMaterialABCDEF0123456789';

function pemBlock(type: string): string {
  return [
    `-----BEGIN ${type}PRIVATE KEY-----`,
    KEY_BODY,
    `-----END ${type}PRIVATE KEY-----`,
  ].join('\n');
}

const KEY_TYPES = ['RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'PGP ', ''];

describe('PEM 私钥整块识别 (#93)', () => {
  for (const keyType of KEY_TYPES) {
    it(`scanForSecrets 识别 ${keyType || 'generic '}PRIVATE KEY 块`, () => {
      const matches = scanForSecrets(pemBlock(keyType));
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.some((m) => m.ruleId === 'ssh-private-key')).toBe(true);
      expect(matches).toHaveLength(1);
    });

    it(`redactSecretsFully 移除 ${keyType || 'generic '}PRIVATE KEY 整块`, () => {
      const text = `before\n${pemBlock(keyType)}\nafter`;
      const result = redactSecretsFully(text);

      expect(result.hit).toBe(true);
      expect(result.text).toBe('before\n[REDACTED]\nafter');
      expect(result.text).not.toContain('PRIVATE KEY');
      expect(result.text).not.toContain(KEY_BODY);
      expect(result.text).not.toContain('-----');
    });

    it(`sanitizeSecrets 移除 ${keyType || 'generic '}PRIVATE KEY 整块材料`, () => {
      const sanitized = sanitizeSecrets(pemBlock(keyType));

      expect(sanitized).not.toContain('PRIVATE KEY');
      expect(sanitized).not.toContain(KEY_BODY);
      expect(sanitized).not.toContain('BEGIN');
      expect(sanitized).toContain('[REDACTED]');
    });
  }

  it('多个私钥块全部移除，其他文本保留', () => {
    const text = [
      '头',
      pemBlock('RSA '),
      '中间',
      pemBlock('EC '),
      '尾',
    ].join('\n');
    const result = redactSecretsFully(text);
    expect(result.text).toBe('头\n[REDACTED]\n中间\n[REDACTED]\n尾');
  });

  it('仅有头行（无 END）的既有规则仍生效', () => {
    const headerOnly = '-----BEGIN RSA PRIVATE KEY-----\nMIIEtruncated';
    const matches = scanForSecrets(headerOnly);
    expect(matches.some((m) => m.ruleId === 'ssh-private-key')).toBe(true);
    expect(redactSecretsFully(headerOnly).hit).toBe(true);
  });

  it('既有 token 规则不受影响（ghp_ 仍识别并整段脱敏）', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    expect(
      scanForSecrets(`token=${token}`).some((m) => m.ruleId === 'github-pat')
    ).toBe(true);
    expect(redactSecretsFully(`token=${token}`).text).toBe(
      'token=[REDACTED]'
    );
  });
});
