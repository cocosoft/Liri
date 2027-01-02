/**
 * 旧库迁移清理后，原 migrateSchema 建立的索引已移入当前 schema；
 * 本用例锁定新库建表即包含这些索引（无需再经旧库补列/补索引路径）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Database } from '@openliri/infra/external';
import { SqliteTaskStore } from '../../src/tasks/db/SqliteTaskStore.js';

describe('任务库当前 schema 索引', () => {
  it('新库包含 idx_usage_owner 与 kanban owner/team/deleted 索引', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-schema-indexes-'));
    const dbPath = join(dir, 'tasks.db');
    const store = new SqliteTaskStore(dbPath);
    try {
      await store.init();
      await store.close();
      const db = await new Promise<Database>((resolve, reject) => {
        const opened = new Database(dbPath, (err: Error | null) =>
          err ? reject(err) : resolve(opened)
        );
      });
      try {
        const rows = await new Promise<Array<{ name: string }>>(
          (resolve, reject) => {
            db.all(
              "SELECT name FROM sqlite_master WHERE type = 'index'",
              (err: Error | null, result: Array<{ name: string }>) =>
                err ? reject(err) : resolve(result)
            );
          }
        );
        const names = rows.map((r) => r.name);
        expect(names).toContain('idx_usage_owner');
        expect(names).toContain('idx_kanban_owner');
        expect(names).toContain('idx_kanban_team');
        expect(names).toContain('idx_kanban_deleted');
      } finally {
        await new Promise<void>((resolve) => db.close(() => resolve()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
});
