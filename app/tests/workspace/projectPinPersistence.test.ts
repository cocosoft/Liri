/**
 * Phase 0.C：工作区置顶/排序字段持久化，且列表按 pinned → sortOrder → updatedAt 排序。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeStore(): { store: ProjectStore; liriDir: string } {
  const liriDir = mkdtempSync(join(tmpdir(), 'pin-liri-'));
  tmpDirs.push(liriDir);
  return {
    store: new ProjectStore(liriDir, new WorkItemStore(liriDir)),
    liriDir,
  };
}

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pin-dir-'));
  tmpDirs.push(dir);
  return dir;
}

describe('ProjectStore — 置顶/排序持久化', () => {
  it('pinned / sortOrder 落盘，跨实例可读', () => {
    const { store, liriDir } = makeStore();
    const p = store.create({
      workspaceId: 'default',
      name: 'p',
      sandboxPath: makeDir(),
    });

    store.update(p.id, { pinned: true, sortOrder: 7 });

    const reopened = new ProjectStore(liriDir, new WorkItemStore(liriDir));
    expect(reopened.get(p.id)?.pinned).toBe(true);
    expect(reopened.get(p.id)?.sortOrder).toBe(7);
  });

  it('列表排序：置顶优先于最近更新；同为置顶按 sortOrder 升序', () => {
    const { store } = makeStore();
    const a = store.create({
      workspaceId: 'default',
      name: 'a',
      sandboxPath: makeDir(),
    });
    const b = store.create({
      workspaceId: 'default',
      name: 'b',
      sandboxPath: makeDir(),
    });
    const c = store.create({
      workspaceId: 'default',
      name: 'c',
      sandboxPath: makeDir(),
    });

    store.update(a.id, { pinned: true, sortOrder: 2 });
    store.update(b.id, { pinned: true, sortOrder: 1 });
    // 让 c 的 updatedAt 最新，验证不会压过置顶项
    store.update(c.id, { description: 'latest' });

    const order = store.list().map((p) => p.id);
    expect(order).toEqual([b.id, a.id, c.id]);
  });
});
