/**
 * Issue #975: 同名新建笔记不得覆盖已有 .ipynb 文件
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarkdownCellImpl, NotebookImpl } from '@openliri/tool-office';
import { NotebookManager } from '@openliri/tool-code/notebook/NotebookManager';

function noteContent(notebook: NotebookImpl): string {
  return notebook.cells
    .map((cell) => (cell as { content?: string }).content ?? '')
    .join('\n\n');
}

describe('NotebookManager 同名保存冲突 (#975)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'liri-notebook-collision-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('同名创建两条笔记使用不同路径且互不覆盖，重载后两条都在', () => {
    const manager = new NotebookManager(dir);
    const first = manager.createNotebook('同名笔记') as NotebookImpl;
    first.addCell(new MarkdownCellImpl('c1', 'first content'));
    manager.saveNotebook(first);

    const second = manager.createNotebook('同名笔记') as NotebookImpl;
    second.addCell(new MarkdownCellImpl('c2', 'second content'));
    manager.saveNotebook(second);

    expect(first.path).toBeTruthy();
    expect(second.path).toBeTruthy();
    expect(second.path).not.toBe(first.path);
    expect(existsSync(first.path!)).toBe(true);
    expect(existsSync(second.path!)).toBe(true);
    expect(
      readdirSync(dir).filter((name) => name.endsWith('.ipynb'))
    ).toHaveLength(2);

    const refreshedFirst = manager.refreshNotebook(first.id) as NotebookImpl;
    expect(noteContent(refreshedFirst)).toBe('first content');

    const reloaded = new NotebookManager(dir);
    const notebooks = reloaded.getNotebooks() as NotebookImpl[];
    expect(notebooks).toHaveLength(2);
    expect(notebooks.map(noteContent).sort()).toEqual([
      'first content',
      'second content',
    ]);
  });

  it('磁盘已有同名 .ipynb（未加载）时也不覆盖', () => {
    const manager = new NotebookManager(dir);
    manager.getNotebooks();
    const existingPath = join(dir, '手写笔记.ipynb');
    writeFileSync(existingPath, '{"sentinel":"keep"}', 'utf8');

    const created = manager.createNotebook('手写笔记') as NotebookImpl;
    created.addCell(new MarkdownCellImpl('c1', 'new content'));
    manager.saveNotebook(created);

    expect(created.path).toBeTruthy();
    expect(created.path).not.toBe(existingPath);
    expect(existsSync(existingPath)).toBe(true);
    expect(existsSync(created.path!)).toBe(true);
  });

  it('标题含非法文件名字符时仍生成合法唯一路径', () => {
    const manager = new NotebookManager(dir);
    const first = manager.createNotebook('a/b:c*?') as NotebookImpl;
    first.addCell(new MarkdownCellImpl('c1', 'one'));
    manager.saveNotebook(first);
    const second = manager.createNotebook('a/b:c*?') as NotebookImpl;
    second.addCell(new MarkdownCellImpl('c2', 'two'));
    manager.saveNotebook(second);

    expect(first.path).not.toBe(second.path);
    expect(existsSync(first.path!)).toBe(true);
    expect(existsSync(second.path!)).toBe(true);
    expect(
      readdirSync(dir).filter((name) => name.endsWith('.ipynb'))
    ).toHaveLength(2);
  });
});
