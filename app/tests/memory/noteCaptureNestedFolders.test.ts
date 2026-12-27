/**
 * Issue #1053: 自动沉淀应递归扫描子目录中的笔记
 */
import { describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

function makeDirs(): {
  notesDir: string;
  quickNotesDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'liri-note-nested-'));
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

describe('自动沉淀子目录扫描 (#1053)', () => {
  it('子目录手写笔记内容一致时判重且不新建根目录文件', async () => {
    const dirs = makeDirs();
    try {
      const nestedDir = join(dirs.notesDir, '工作', '项目');
      mkdirSync(nestedDir, { recursive: true });
      const nestedPath = join(nestedDir, 'manual.md');
      writeFileSync(nestedPath, '记一下：嵌套要点\n\n---\n\n回复', 'utf8');
      const result = await captureTurnNote(
        {
          userContent: '记一下：嵌套要点',
          assistantContent: '回复',
          sessionId: 's-nested-dup',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(false);
      expect(result.reason).toBe('duplicate');
      expect(result.existingPath).toBe(nestedPath);
      expect(
        readdirSync(dirs.notesDir).filter((name) => name.endsWith('.md'))
      ).toEqual([]);
    } finally {
      dirs.cleanup();
    }
  });

  it('知识库速记子目录中的相同内容也能判重', async () => {
    const dirs = makeDirs();
    try {
      const inbox = join(dirs.quickNotesDir, 'inbox');
      mkdirSync(inbox, { recursive: true });
      const nestedPath = join(inbox, 'quick.md');
      writeFileSync(nestedPath, '记一下：速记嵌套\n\n---\n\n好的', 'utf8');
      const result = await captureTurnNote(
        {
          userContent: '记一下：速记嵌套',
          assistantContent: '好的',
          sessionId: 's-quick-nested',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(false);
      expect(result.reason).toBe('duplicate');
      expect(result.existingPath).toBe(nestedPath);
    } finally {
      dirs.cleanup();
    }
  });

  it('子目录同一会话自动笔记继续整合且不新增根目录文件', async () => {
    const dirs = makeDirs();
    try {
      const nestedDir = join(dirs.notesDir, '归档');
      mkdirSync(nestedDir, { recursive: true });
      const nestedPath = join(nestedDir, 'session.md');
      writeFileSync(
        nestedPath,
        [
          '---',
          'title: "会话笔记"',
          'source: "auto-memory"',
          'scope: "session"',
          'savedFrom: "s-nested-session"',
          'savedAt: "2026-01-01T00:00:00.000Z"',
          '---',
          '',
          '旧内容',
          '',
        ].join('\n'),
        'utf8'
      );
      const result = await captureTurnNote(
        {
          userContent: '记一下：新内容',
          assistantContent: '回复2',
          sessionId: 's-nested-session',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      expect(result.consolidated).toBe(true);
      expect(result.path).toBe(nestedPath);
      expect(
        readdirSync(dirs.notesDir).filter((name) => name.endsWith('.md'))
      ).toEqual([]);
      const raw = readFileSync(nestedPath, 'utf8');
      expect(raw).toContain('旧内容');
      expect(raw).toContain('新内容');
      expect(raw.split('source: "auto-memory"').length - 1).toBe(1);
    } finally {
      dirs.cleanup();
    }
  });

  it('子目录旧自动笔记参与超限淘汰，手写笔记保留', async () => {
    const dirs = makeDirs();
    try {
      const archive = join(dirs.notesDir, '旧归档');
      mkdirSync(archive, { recursive: true });
      const oldNested = join(archive, 'old.md');
      writeFileSync(
        oldNested,
        [
          '---',
          'title: "旧自动"',
          'source: "auto-memory"',
          'scope: "session"',
          'savedFrom: "s-old"',
          'savedAt: "2020-01-01T00:00:00.000Z"',
          '---',
          '',
          '旧内容',
          '',
        ].join('\n'),
        'utf8'
      );
      const newerRoot = join(dirs.notesDir, 'newer.md');
      writeFileSync(
        newerRoot,
        [
          '---',
          'title: "较新自动"',
          'source: "auto-memory"',
          'scope: "session"',
          'savedFrom: "s-newer"',
          'savedAt: "2021-01-01T00:00:00.000Z"',
          '---',
          '',
          '较新内容',
          '',
        ].join('\n'),
        'utf8'
      );
      const manual = join(dirs.notesDir, 'manual.md');
      writeFileSync(manual, '# 手写\nkeep me', 'utf8');

      const result = await captureTurnNote(
        {
          userContent: '记一下：最新内容',
          assistantContent: '回复3',
          sessionId: 's-newest',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
          maxAutoNotes: 2,
        }
      );
      expect(result.captured).toBe(true);
      expect(existsSync(oldNested)).toBe(false);
      expect(existsSync(newerRoot)).toBe(true);
      expect(existsSync(manual)).toBe(true);
      expect(existsSync(result.path!)).toBe(true);
    } finally {
      dirs.cleanup();
    }
  });
});
