import { describe, expect, it } from 'bun:test';
import { redactForCloudUpload } from '../src';

describe('sync upload redaction preview', () => {
  it('redacts credentials, local paths and tokens without mutating input', () => {
    const input = {
      title: 'Release notes',
      password: 'p@ssw0rd',
      nested: {
        apiKey: 'super-secret-key',
        windowsPath: 'C:\\Users\\alice\\secret.txt',
        macPath: '/Users/alice/notes.md',
        note: 'Bearer abc.def.ghi',
      },
      env: { TOKEN: 'abc' },
      items: [
        { refresh_token: 'refresh-value', text: 'normal text' },
      ],
    };
    const snapshot = JSON.stringify(input);
    const result = redactForCloudUpload(input);
    expect(JSON.stringify(input)).toBe(snapshot);
    const serialized = JSON.stringify(result.preview);
    expect(serialized).not.toContain('p@ssw0rd');
    expect(serialized).not.toContain('super-secret-key');
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('abc.def.ghi');
    expect(serialized).not.toContain('refresh-value');
    expect(serialized).toContain('Release notes');
    expect(serialized).toContain('normal text');
    expect(result.totalRedactions).toBeGreaterThanOrEqual(7);
    expect(result.redactions.some((r) => r.reason === 'sensitive-key')).toBe(
      true
    );
    expect(result.redactions.some((r) => r.reason === 'local-path')).toBe(
      true
    );
    expect(result.redactions.some((r) => r.reason === 'secret-token')).toBe(
      true
    );
  });

  it('handles circular references and depth limits', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    const result = redactForCloudUpload(circular);
    expect(result.redactions).toContainEqual({
      path: 'self',
      reason: 'circular',
    });
    expect((result.preview as Record<string, unknown>).self).toBe(
      '[circular]'
    );
  });
});
