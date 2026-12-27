/**
 * Issue #1592: 引号/命令行内 Cookie/Set-Cookie 头应完整脱敏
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-cookie-quoted-'));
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

describe('自动沉淀引号内 Cookie 头脱敏 (#1592)', () => {
  it('命令行引号内 Cookie/Set-Cookie 后续值不漏脱敏', async () => {
    const dirs = makeDirs();
    try {
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：\n` +
            `curl -H 'Cookie: foo=bar; sid=topsecretcookie' https://example.com\n` +
            `--header "Set-Cookie: a=1; sid=quotedsecret"`,
          assistantContent: 'ok',
          sessionId: 's-cookie-quoted',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      for (const secret of [
        'topsecretcookie',
        'quotedsecret',
        'foo=bar',
        'sid=topsecretcookie',
      ]) {
        expect(written).not.toContain(secret);
      }
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
