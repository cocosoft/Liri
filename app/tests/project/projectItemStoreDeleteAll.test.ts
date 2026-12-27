import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Database } from '@openliri/infra/external';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';

const dataDir = join(
  tmpdir(),
  `project-item-delete-all-${Date.now()}-${Math.random().toString(16).slice(2)}`
);

afterAll(() => {
  try {
    rmSync(dataDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ProjectItemStore.deleteAll — FTS 同步清理', () => {
  it('清空项目条目后主表与 FTS 索引均无残留', async () => {
    const pid = `p-delete-all-${Date.now()}`;
    mkdirSync(join(dataDir, 'projects', pid), { recursive: true });
    const store = new ProjectItemStore(pid, dataDir);
    try {
      await store.initialize();
      await store.upsert({
        id: 'c1',
        projectId: pid,
        kind: 'context',
        type: 'goal',
        title: 'alpha',
        content: 'alpha unique token',
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      });
      expect(await store.search('alpha')).toHaveLength(1);

      await store.deleteAll();
      expect(await store.list()).toEqual([]);
      expect(await store.search('alpha')).toEqual([]);
    } finally {
      await store.close();
    }

    const raw = new Database(join(dataDir, 'projects', pid, 'items.db'));
    try {
      const row = await new Promise<{ c: number }>((resolve, reject) => {
        raw.get(
          'SELECT COUNT(*) AS c FROM project_items_fts',
          (err: Error | null, result: { c: number }) =>
            err ? reject(err) : resolve(result)
        );
      });
      expect(row.c).toBe(0);
    } finally {
      raw.close();
    }
  });
});
