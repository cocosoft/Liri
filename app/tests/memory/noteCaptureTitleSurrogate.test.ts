/**
 * Issue #1352: 自动沉淀标题/文件名按 Unicode 码点截断，不得劈开 emoji 代理对
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

function makeDirs(): {
  notesDir: string;
  quickNotesDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'liri-note-title-surrogate-'));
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

describe('自动沉淀标题/文件名代理对截断 (#1352)', () => {
  it('60/48 码点边界 emoji 完整保留，标题与文件内容无替换符', async () => {
    const dirs = makeDirs();
    try {
      const title60 = `${'a'.repeat(59)}😀`;
      const result60 = await captureTurnNote(
        {
          userContent: `记一下：${title60}`,
          assistantContent: '回复',
          sessionId: 's-60',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result60.captured).toBe(true);
      expect(result60.title).toBe(title60);
      const content60 = readFileSync(result60.path!, 'utf8');
      expect(content60).toContain(title60);
      expect(content60).not.toContain('\uFFFD');

      const title48 = `${'a'.repeat(47)}😀`;
      const result48 = await captureTurnNote(
        {
          userContent: `记一下：${title48}`,
          assistantContent: '回复2',
          sessionId: 's-48',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result48.captured).toBe(true);
      expect(result48.title).toBe(title48);
      const fileName = basename(result48.path!);
      expect(fileName).toContain(`${title48}-`);
      expect(fileName).not.toContain('\uFFFD');
      expect(readFileSync(result48.path!, 'utf8')).not.toContain('\uFFFD');
    } finally {
      dirs.cleanup();
    }
  });
});
