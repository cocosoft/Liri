/**
 * Issue #1671: Cookie 脱敏规则不应误伤普通 cookie: 普通文本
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-cookie-fp-'));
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

describe('自动沉淀 Cookie 普通词不误脱敏 (#1671)', () => {
  it('cookie: oatmeal raisin recipe 保持原样', async () => {
    const dirs = makeDirs();
    try {
      const result = await captureTurnNote(
        {
          userContent: '记一下：cookie: oatmeal raisin recipe',
          assistantContent: 'ok',
          sessionId: 's-cookie-fp',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      expect(written).toContain('cookie: oatmeal raisin recipe');
      expect(written).not.toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
