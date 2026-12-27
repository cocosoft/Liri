/**
 * Issue #979: 会话自动笔记整合后，重复捕获同一段内容仍需判重
 */
import { describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

function makeDirs(): {
  notesDir: string;
  quickNotesDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'liri-note-consolidation-'));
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

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('自动沉淀会话整合去重 (#979)', () => {
  const noteA = {
    userContent: '记一下：会话要点A',
    assistantContent: '回复A',
    sessionId: 's-consolidation',
  };
  const noteB = {
    userContent: '记一下：会话要点B',
    assistantContent: '回复B',
    sessionId: 's-consolidation',
  };
  const noteC = {
    userContent: '记一下：会话要点C',
    assistantContent: '回复C',
    sessionId: 's-consolidation',
  };

  it('A→B 整合后再捕获 A 返回 duplicate 且文件不变', async () => {
    const dirs = makeDirs();
    try {
      const opts = {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
      };
      const first = await captureTurnNote(noteA, opts);
      expect(first.captured).toBe(true);
      const second = await captureTurnNote(noteB, opts);
      expect(second.captured).toBe(true);
      expect(second.consolidated).toBe(true);

      const before = readFileSync(first.path!, 'utf8');
      const again = await captureTurnNote(noteA, opts);
      expect(again.captured).toBe(false);
      expect(again.reason).toBe('duplicate');
      expect(again.existingPath).toBe(first.path);
      expect(readFileSync(first.path!, 'utf8')).toBe(before);
      expect(countOccurrences(before, '记一下：会话要点A')).toBe(1);
      expect(countOccurrences(before, '记一下：会话要点B')).toBe(1);
    } finally {
      dirs.cleanup();
    }
  });

  it('A→B 整合后再捕获 B 返回 duplicate 且文件不变', async () => {
    const dirs = makeDirs();
    try {
      const opts = {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
      };
      const first = await captureTurnNote(noteA, opts);
      expect(first.captured).toBe(true);
      const second = await captureTurnNote(noteB, opts);
      expect(second.captured).toBe(true);
      const before = readFileSync(first.path!, 'utf8');
      const again = await captureTurnNote(noteB, opts);
      expect(again.captured).toBe(false);
      expect(again.reason).toBe('duplicate');
      expect(readFileSync(first.path!, 'utf8')).toBe(before);
      expect(countOccurrences(before, '记一下：会话要点B')).toBe(1);
    } finally {
      dirs.cleanup();
    }
  });

  it('A→B 后新内容 C 仍可整合，三段内容各出现一次且 frontmatter 不重复', async () => {
    const dirs = makeDirs();
    try {
      const opts = {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
      };
      const first = await captureTurnNote(noteA, opts);
      expect(first.captured).toBe(true);
      const second = await captureTurnNote(noteB, opts);
      expect(second.captured).toBe(true);
      const third = await captureTurnNote(noteC, opts);
      expect(third.captured).toBe(true);
      expect(third.consolidated).toBe(true);
      expect(third.path).toBe(first.path);
      expect(
        readdirSync(dirs.notesDir).filter((n) => n.endsWith('.md'))
      ).toHaveLength(1);

      const raw = readFileSync(first.path!, 'utf8');
      expect(countOccurrences(raw, '记一下：会话要点A')).toBe(1);
      expect(countOccurrences(raw, '记一下：会话要点B')).toBe(1);
      expect(countOccurrences(raw, '记一下：会话要点C')).toBe(1);
      expect(countOccurrences(raw, 'source: "auto-memory"')).toBe(1);
    } finally {
      dirs.cleanup();
    }
  });
});
