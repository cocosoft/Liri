/**
 * Issue #1460: 自动沉淀脱敏应完整移除 Bearer/Basic 凭据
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-auth-redaction-'));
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

describe('自动沉淀认证头脱敏 (#1460)', () => {
  it('Authorization Bearer JWT / Basic / token=Bearer 完整脱敏', async () => {
    const dirs = makeDirs();
    try {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.secretpayload';
      const basic = 'dXNlcjpwYXNz';
      const bearerValue = 'bearer-token-abc';
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：Authorization: Bearer ${jwt}\n` +
            `authorization: Basic ${basic}\n` +
            `token=Bearer ${bearerValue}`,
          assistantContent: 'ok',
          sessionId: 's-auth-redact',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      expect(written).not.toContain(jwt);
      expect(written).not.toContain('secretpayload');
      expect(written).not.toContain(basic);
      expect(written).not.toContain(bearerValue);
      expect(written).not.toContain('Bearer eyJ');
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
