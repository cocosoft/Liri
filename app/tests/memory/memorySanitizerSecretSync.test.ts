/**
 * GitHub #419：MemorySanitizer 复用 SecretScanner 规则源，sk-proj/PEM/Bearer 均脱敏。
 */
import { describe, expect, it } from 'bun:test';
import { MemorySanitizer } from '@openliri/infra/memory/MemorySanitizer';

describe('MemorySanitizer 统一密钥规则（#419）', () => {
  it('sk-proj / PEM / Bearer 在 standard 层被移除并产生 warning', () => {
    const sanitizer = new MemorySanitizer();
    const secretText = [
      'key sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      '-----BEGIN PRIVATE KEY-----',
      'MIIEVQIBADANBgkqhkiG9w0BAQEFAASC',
      '-----END PRIVATE KEY-----',
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    ].join('\n');

    const result = sanitizer.sanitize(secretText, 'standard');
    expect(result.changed).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.output).not.toContain(
      'sk-proj-abcdefghijklmnopqrstuvwxyz123456'
    );
    expect(result.output).not.toContain('BEGIN PRIVATE KEY');
    expect(result.output).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(result.output).toContain('[敏感信息已移除]');
  });

  it('普通文本保持原样', () => {
    const sanitizer = new MemorySanitizer();
    const result = sanitizer.sanitize('普通记忆内容 hello world', 'standard');
    expect(result.changed).toBe(false);
    expect(result.output).toBe('普通记忆内容 hello world');
  });
});
