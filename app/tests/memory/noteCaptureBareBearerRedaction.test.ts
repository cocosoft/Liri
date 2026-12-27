/**
 * Issue #1612: 自动沉淀脱敏应覆盖无键名的独立 Bearer/Basic 令牌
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-bare-bearer-'));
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

describe('自动沉淀无键 Bearer 令牌脱敏 (#1612)', () => {
  it('独立 Bearer JWT 与 Basic base64 完整脱敏', async () => {
    const dirs = makeDirs();
    try {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.barepayload';
      const basic = 'dXNlcjpwYXNz';
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：上游返回 Bearer ${jwt}\n` + `以及 Basic ${basic}`,
          assistantContent: 'ok',
          sessionId: 's-bare-bearer',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      for (const secret of [jwt, 'barepayload', basic]) {
        expect(written).not.toContain(secret);
      }
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
