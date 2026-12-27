/**
 * Issue #1572: 自动沉淀脱敏覆盖带前缀/后缀的常见密钥键名
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

function makeDirs(): {
  notesDir: string;
  quickNotesDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'liri-note-prefixed-key-redaction-'));
  const notesDir = join(root, 'data', 'notebooks');
  const quickNotesDir = join(root, 'knowledge', 'quick-notes');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(quickNotesDir, { recursive: true });
  return {
    notesDir,
    quickNotesDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('自动沉淀带前缀密钥键名脱敏 (#1572)', () => {
  it('access_token / refresh_token / client_secret / secret_key / x-api-key 完整脱敏', async () => {
    const dirs = makeDirs();
    try {
      const secrets = [
        'access-secret-value',
        'refresh-secret-value',
        'client secret pass',
        'secret-key-value',
        'x-api-secret-value',
      ];
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：access_token=${secrets[0]}\n` +
            `refresh_token=${secrets[1]}\n` +
            `client_secret="${secrets[2]}"\n` +
            `secret_key=${secrets[3]}\n` +
            `x-api-key=${secrets[4]}`,
          assistantContent: 'ok',
          sessionId: 's-prefixed-key-redact',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      for (const secret of secrets) {
        expect(written).not.toContain(secret);
      }
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
