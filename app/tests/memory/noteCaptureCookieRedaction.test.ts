/**
 * Issue #1587: 自动沉淀脱敏应覆盖 Cookie/Set-Cookie 头与 JSON cookie 键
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-cookie-redaction-'));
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

describe('自动沉淀 Cookie 头脱敏 (#1587)', () => {
  it('Cookie/Set-Cookie 多值头与 JSON cookie 键完整脱敏', async () => {
    const dirs = makeDirs();
    try {
      const secrets = [
        'session-abc-123',
        'csrf-xyz-789',
        'sessionid-def-456',
        'json-cookie-ghi-789',
      ];
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：\n` +
            `Cookie: session=${secrets[0]}; csrftoken=${secrets[1]}\n` +
            `Set-Cookie: sessionid=${secrets[2]}; HttpOnly\n` +
            `{"cookie": "${secrets[3]}"}`,
          assistantContent: 'ok',
          sessionId: 's-cookie-redact',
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
      expect(written).not.toContain('csrf-xyz');
      expect(written).not.toContain('HttpOnly');
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
