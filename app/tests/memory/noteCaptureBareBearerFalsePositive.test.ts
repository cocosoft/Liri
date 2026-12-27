/**
 * Issue #1628: 独立 Bearer/Basic 脱敏规则不应误伤普通英文短语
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-bare-false-positive-'));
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

describe('自动沉淀 Bearer/Basic 普通词不误脱敏 (#1628)', () => {
  it('Basic authentication / Bearer functionality 等普通短语保持原样', async () => {
    const dirs = makeDirs();
    try {
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：Basic authentication is required for this API\n` +
            `Bearer functionality should remain in docs`,
          assistantContent: 'ok',
          sessionId: 's-bare-fp',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      expect(written).toContain(
        'Basic authentication is required for this API'
      );
      expect(written).toContain('Bearer functionality should remain in docs');
      expect(written).not.toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
