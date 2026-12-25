/**
 * Task 4：notebook 工具的笔记搜索（Agent 可检索 .ipynb / 允许根 Markdown / 知识库速记）
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

let root: string;
let toolCode: typeof import('@openliri/tool-code');
let adapter: InstanceType<typeof toolCode.NotebookToolAdapter>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-note-search-'));
  setUserDataDirOverride(root);
  toolCode = await import('@openliri/tool-code');
  toolCode.notebookManager.setNotebookDir(join(root, 'data', 'notebooks'));
  adapter = new toolCode.NotebookToolAdapter();
  const nb = toolCode.notebookManager.createNotebook('搜索笔记本');
  (nb as unknown as { addCell(cell: unknown): void }).addCell(
    new toolCode.MarkdownCellImpl('c1', '# note\nneedle in notebook')
  );
  toolCode.notebookManager.saveNotebook(nb);
  mkdirSync(join(root, 'data', 'notebooks'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'notebooks', 'md-note.md'),
    '# md\nneedle in md',
    'utf8'
  );
  mkdirSync(join(root, 'knowledge', 'quick-notes'), { recursive: true });
  writeFileSync(
    join(root, 'knowledge', 'quick-notes', 'quick.md'),
    '# quick\nneedle in quick',
    'utf8'
  );
  mkdirSync(join(root, 'data', 'notebooks', 'sub', 'deep'), {
    recursive: true,
  });
  writeFileSync(
    join(root, 'data', 'notebooks', 'sub', 'deep', 'nested.md'),
    '# nested\nneedle in nested folder',
    'utf8'
  );
  writeFileSync(
    join(root, 'data', 'notebooks', 'ws-scope.md'),
    '---\nscope: workspace\nsource: chat-save\ntags: 工作, 重要\n---\n\nneedle ws scope',
    'utf8'
  );
  writeFileSync(
    join(root, 'data', 'notebooks', 'session-scope.md'),
    '---\nscope: session\nsource: auto-memory\n---\n\nneedle session scope',
    'utf8'
  );
});

afterAll(() => {
  setUserDataDirOverride(null);
  toolCode?.notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('notebook 工具笔记搜索（Task 4）', () => {
  it('validateParams 要求 search 提供 query', () => {
    expect(adapter.validateParams({ action: 'search' }).result).toBe(false);
    expect(
      adapter.validateParams({ action: 'search', query: 'needle' }).result
    ).toBe(true);
  });

  it('search action 命中 ipynb/md/速记并返回片段与路径', async () => {
    const result = await adapter.execute(
      { action: 'search', query: 'NEEDLE' },
      {} as never
    );
    expect(result.success).toBe(true);
    const data = result.data as {
      notes: Array<{
        kind: string;
        title: string;
        snippet?: string;
        path?: string;
        notebookId?: string;
      }>;
      total: number;
      query?: string;
    };
    expect(data.total).toBeGreaterThanOrEqual(4);
    expect(
      data.notes.some((n) => n.title === '搜索笔记本' && n.kind === 'notebook')
    ).toBe(true);
    expect(
      data.notes.some((n) => n.title === 'md-note' && n.kind === 'markdown')
    ).toBe(true);
    expect(
      data.notes.some((n) => n.title === 'quick' && n.kind === 'markdown')
    ).toBe(true);
    expect(
      data.notes.some((n) => n.title === 'nested' && n.kind === 'markdown')
    ).toBe(true);
    for (const note of data.notes) {
      expect((note.snippet ?? '').toLowerCase()).toContain('needle');
    }
  });

  it('作用域优先级：workspace 排在 user/session 前，并返回 scope/source', () => {
    const hits = toolCode.searchNotesInStore('needle', 20);
    const ws = hits.find((h) => h.title === 'ws-scope');
    expect(ws?.scope).toBe('workspace');
    expect(ws?.source).toBe('chat-save');
    expect(ws?.tags).toEqual(['工作', '重要']);
    const session = hits.find((h) => h.title === 'session-scope');
    expect(session?.scope).toBe('session');
    expect(session?.source).toBe('auto-memory');
    const top = toolCode.searchNotesInStore('needle', 1);
    expect(top).toHaveLength(1);
    expect(top[0]?.title).toBe('ws-scope');
  });

  it('知识搜索 notes 分桶映射：支持标签过滤并返回 scope/source/path', () => {
    const all = toolCode.searchNoteKnowledgeBucket('needle', undefined, 20);
    const ws = all.find((n) => n.title === 'ws-scope');
    expect(ws).toBeDefined();
    expect(ws?.source).toBe('note');
    expect(ws?.scope).toBe('workspace');
    expect(ws?.category).toBe('笔记');
    expect(ws?.tags).toEqual(['工作', '重要']);
    expect(typeof ws?.docPath).toBe('string');

    const filtered = toolCode.searchNoteKnowledgeBucket('needle', ['工作'], 20);
    expect(filtered.some((n) => n.title === 'ws-scope')).toBe(true);
    expect(filtered.some((n) => n.title === 'session-scope')).toBe(false);
    expect(
      toolCode.searchNoteKnowledgeBucket('needle', ['无此标签'], 20)
    ).toEqual([]);
  });

  it('共享片段函数大小写不敏感并首尾截断', () => {
    const snippet = toolCode.noteSearchSnippet(
      `${'x'.repeat(100)}Needle${'y'.repeat(100)}`,
      'needle'
    );
    expect(snippet?.toLowerCase()).toContain('needle');
    expect(snippet?.startsWith('…')).toBe(true);
    expect(snippet?.endsWith('…')).toBe(true);
  });
});
