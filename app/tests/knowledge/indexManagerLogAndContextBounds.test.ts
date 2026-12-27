/**
 * Issue #1450：IndexManager 最近日志与索引上下文边界收敛。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IndexManager } from '@openliri/knowledge/IndexManager';

let root: string;
let im: IndexManager;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'kb-indexmanager-bounds-'));
  writeFileSync(join(root, 'a.md'), '---\ntitle: A\n---\nbody', 'utf-8');
  writeFileSync(join(root, 'b.md'), '---\ntitle: B\n---\nbody', 'utf-8');
  writeFileSync(join(root, 'c.md'), '---\ntitle: C\n---\nbody', 'utf-8');
  im = new IndexManager(root);
  for (const source of ['s1', 's2', 's3']) {
    await im.appendLog({
      timestamp: new Date().toISOString() as unknown as number,
      action: 'compile',
      source,
      pages: ['a.md'],
    });
  }
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('IndexManager 日志/上下文边界', () => {
  it('getRecentLogs 0/负数收敛；getIndexContext 上限收敛', async () => {
    expect(await im.getRecentLogs(0)).toHaveLength(0);
    expect(await im.getRecentLogs(-1)).toHaveLength(0);
    const all = await im.getRecentLogs(3);
    expect(all).toHaveLength(3);
    const last2 = await im.getRecentLogs(2);
    expect(last2).toHaveLength(2);
    expect(last2).toEqual(all.slice(-2));

    const emptyCtx = await im.getIndexContext(0);
    expect(emptyCtx).toContain('页面数: 3');
    expect(emptyCtx).not.toContain('\n- ');
    const nanCtx = await im.getIndexContext(Number.NaN);
    expect(nanCtx.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(
      3
    );
    const twoCtx = await im.getIndexContext(2);
    expect(twoCtx.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(
      2
    );
  });
});
