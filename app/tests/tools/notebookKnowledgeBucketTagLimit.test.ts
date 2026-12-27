/**
 * Issue #1485: 知识库笔记分桶标签过滤应先于 limit 截断
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  notebookManager,
  searchNoteKnowledgeBucket,
  searchNotesInStore,
} from '@openliri/tool-code';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-bucket-tag-limit-'));
  setUserDataDirOverride(root);
  const notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  writeFileSync(
    join(notesDir, 'ws-note.md'),
    '---\ntitle: "ws-note"\nscope: "workspace"\n---\n\nneedle workspace body',
    'utf8'
  );
  writeFileSync(
    join(notesDir, 'user-note.md'),
    '---\ntitle: "user-note"\nscope: "user"\ntags: "工作"\n---\n\nneedle user body',
    'utf8'
  );
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('知识库笔记分桶标签过滤前置 (#1485)', () => {
  it('标签过滤在 limit 前生效，不丢失低优先级但匹配标签的笔记', () => {
    const bucket = searchNoteKnowledgeBucket('needle', ['工作'], 1);
    expect(bucket).toHaveLength(1);
    expect(bucket[0].title).toBe('user-note');
    expect(bucket[0].tags).toEqual(['工作']);

    const direct = searchNotesInStore('needle', 1);
    expect(direct).toHaveLength(1);
    expect(direct[0].title).toBe('ws-note');
  });
});
