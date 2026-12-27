/**
 * Issue #1167: 超长标题创建笔记不应因文件名过长失败
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarkdownCellImpl, NotebookImpl } from '@openliri/tool-office';
import { NotebookManager } from '@openliri/tool-code/notebook/NotebookManager';

describe('NotebookManager 超长标题保存 (#1167)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'liri-notebook-long-title-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('超长中文标题创建保存成功、标题完整、同名冲突唯一且可重新加载', () => {
    const manager = new NotebookManager(dir);
    const longTitle = '长'.repeat(250);

    const first = manager.createNotebook(longTitle) as NotebookImpl;
    first.addCell(new MarkdownCellImpl('c1', 'long title content'));
    manager.saveNotebook(first);
    expect(first.name).toBe(longTitle);
    expect(first.path).toBeTruthy();
    expect(existsSync(first.path!)).toBe(true);

    const second = manager.createNotebook(longTitle) as NotebookImpl;
    second.addCell(new MarkdownCellImpl('c2', 'second long content'));
    manager.saveNotebook(second);
    expect(second.path).toBeTruthy();
    expect(second.path).not.toBe(first.path);
    expect(existsSync(second.path!)).toBe(true);

    const reloaded = new NotebookManager(dir);
    const notebooks = reloaded.getNotebooks() as NotebookImpl[];
    expect(notebooks).toHaveLength(2);
    expect(
      notebooks
        .map((notebook) =>
          notebook.cells
            .map((cell) => (cell as { content?: string }).content ?? '')
            .join('')
        )
        .sort()
    ).toEqual(['long title content', 'second long content']);
  });
});
