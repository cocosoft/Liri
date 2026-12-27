/**
 * Issue #1256: 自动沉淀去重需兼容旧版自定义格式 .ipynb
 */
import { describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-legacy-ipynb-'));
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

describe('自动沉淀旧格式 ipynb 去重 (#1256)', () => {
  it('旧自定义格式与标准 Jupyter 格式 .ipynb 的相同正文均判重', async () => {
    const dirs = makeDirs();
    try {
      const legacyPath = join(dirs.notesDir, 'legacy.ipynb');
      writeFileSync(
        legacyPath,
        JSON.stringify({
          id: 'legacy-1',
          name: '旧格式笔记',
          version: '1.0.0',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          metadata: {},
          cells: [
            {
              id: 'c1',
              type: 'markdown',
              content: '记一下：旧格式要点\n\n---\n\n回复',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              metadata: {},
            },
          ],
        }),
        'utf8'
      );
      const standardPath = join(dirs.notesDir, 'standard.ipynb');
      writeFileSync(
        standardPath,
        JSON.stringify({
          cells: [
            {
              id: 'c2',
              cell_type: 'markdown',
              metadata: {},
              source: ['记一下：标准格式要点\n', '\n', '---\n', '\n', '回复'],
            },
          ],
          metadata: {},
          nbformat: 4,
          nbformat_minor: 5,
        }),
        'utf8'
      );

      const legacyResult = await captureTurnNote(
        {
          userContent: '记一下：旧格式要点',
          assistantContent: '回复',
          sessionId: 's-legacy',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(legacyResult.captured).toBe(false);
      expect(legacyResult.reason).toBe('duplicate');
      expect(legacyResult.existingPath).toBe(legacyPath);

      const standardResult = await captureTurnNote(
        {
          userContent: '记一下：标准格式要点',
          assistantContent: '回复',
          sessionId: 's-standard',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(standardResult.captured).toBe(false);
      expect(standardResult.reason).toBe('duplicate');
      expect(standardResult.existingPath).toBe(standardPath);
      expect(
        readdirSync(dirs.notesDir).filter((name) => name.endsWith('.md'))
      ).toEqual([]);
    } finally {
      dirs.cleanup();
    }
  });

  it('旧格式笔记存在时新内容仍可正常沉淀', async () => {
    const dirs = makeDirs();
    try {
      writeFileSync(
        join(dirs.notesDir, 'legacy.ipynb'),
        JSON.stringify({
          id: 'legacy-2',
          name: '旧格式笔记',
          cells: [
            {
              id: 'c1',
              type: 'markdown',
              content: '旧内容',
            },
          ],
        }),
        'utf8'
      );
      const result = await captureTurnNote(
        {
          userContent: '记一下：全新要点',
          assistantContent: '新回复',
          sessionId: 's-new',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      expect(
        readdirSync(dirs.notesDir).filter((name) => name.endsWith('.md'))
      ).toHaveLength(1);
    } finally {
      dirs.cleanup();
    }
  });
});
