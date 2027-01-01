import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { Database } from '@openliri/infra/external';

const dataDir = mkdtempSync(join(tmpdir(), 'project-item-migration-'));
const projectId = `p-mig-${Date.now()}`;
const projectDir = join(dataDir, 'projects', projectId);

afterAll(() => {
  try {
    rmSync(dataDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ProjectItemStore — 存量库补 domain 列', () => {
  it('旧表无 domain 列时 initialize 幂等补列并支持 upsert/list', async () => {
    const pid = `p-old-schema-${Date.now()}`;
    const dir = join(dataDir, 'projects', pid);
    mkdirSync(dir, { recursive: true });
    const raw = new Database(join(dir, 'items.db'));
    await new Promise<void>((resolve, reject) => {
      raw.run(
        `CREATE TABLE project_items (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('context', 'artifact')),
          type TEXT,
          title TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          summary TEXT,
          session_id TEXT,
          message_id TEXT,
          work_item_id TEXT,
          assignment_id TEXT,
          ref_ids TEXT,
          phase TEXT,
          tags TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`,
        (err: Error | null) => (err ? reject(err) : resolve())
      );
    });
    raw.close();

    const store = new ProjectItemStore(pid, dataDir);
    try {
      await store.initialize();
      await store.upsert({
        id: 'c1',
        projectId: pid,
        kind: 'context',
        type: 'goal',
        domain: '旧库域',
        title: '目标',
        content: '目标',
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      });
      const items = await store.list('context');
      expect(items.find((i) => i.id === 'c1')?.domain).toBe('旧库域');
    } finally {
      await store.close();
    }
  });
});
