/**
 * M14（2026-10-30）：废弃表 `work_items` 已从 `TASKS_SCHEMA` 删除。
 *
 * 旧库补列 / 空表回收的运行时兼容逻辑已随旧迁移清理移除（无兼容策略）。
 * 本用例只保留当前新库 schema 断言：新库不创建 `work_items`，其他任务表照常创建。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { Database } from '@openliri/infra/external';
import { SqliteTaskStore } from '../../src/tasks/db/SqliteTaskStore.js';

let root: string;

function openDb(path: string): Promise<Database> {
  return new Promise((resolve, reject) => {
    const db = new Database(path, (err: Error | null) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

function query(
  db: Database,
  sql: string
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    db.all(sql, (err: Error | null, rows: Array<Record<string, unknown>>) =>
      err ? reject(err) : resolve(rows)
    );
  });
}

/** 表是否存在（按 sqlite_master 判定，不看数据行） */
async function tableExists(db: Database, name: string): Promise<boolean> {
  const rows = await query(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${name}'`
  );
  return rows.length > 0;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-workitems-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('M14 废弃表 work_items（新库 schema）', () => {
  it('新库不再创建 work_items，其他任务表照常创建', async () => {
    const dbPath = join(root, 'fresh.db');
    const store = new SqliteTaskStore(dbPath);
    await store.init();
    await store.close();

    const db = await openDb(dbPath);
    try {
      expect(await tableExists(db, 'work_items')).toBe(false);
      // 其他任务表照常创建（零行为变更）
      expect(await tableExists(db, 'task_states')).toBe(true);
      expect(await tableExists(db, 'task_runs')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => db.close(() => resolve()));
    }
  });
});
