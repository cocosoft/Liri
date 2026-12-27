import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';

const dataDir = join(
  tmpdir(),
  `project-item-search-limit-${Date.now()}-${Math.random().toString(16).slice(2)}`
);

afterAll(() => {
  try {
    rmSync(dataDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ProjectItemStore.search — limit 归一化', () => {
  it('非法 limit 不抛错并回退默认 20；正整数正常截断', async () => {
    const pid = `p-search-limit-${Date.now()}`;
    mkdirSync(join(dataDir, 'projects', pid), { recursive: true });
    const store = new ProjectItemStore(pid, dataDir);
    try {
      await store.initialize();
      for (let i = 1; i <= 3; i++) {
        await store.upsert({
          id: `c${i}`,
          projectId: pid,
          kind: 'context',
          type: 'goal',
          title: `alpha ${i}`,
          content: `alpha item ${i}`,
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z',
        });
      }

      for (const limit of [Number.NaN, 1.5, 0, -1, Number.POSITIVE_INFINITY]) {
        const results = await store.search('alpha', limit);
        expect(results, String(limit)).toHaveLength(3);
      }
      expect(await store.search('alpha', 2)).toHaveLength(2);
      expect(await store.search('notfound-query', Number.NaN)).toEqual([]);
      expect(await store.search('notfound-query', -1)).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
