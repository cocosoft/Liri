/**
 * ST-2 恢复演练：真实 SQLite 备份 → 修改 → restore 回到备份时点；
 * 无可用备份时不得覆盖当前数据库。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupManager } from '../../../packages/infra/src/monitoring/backup/BackupManager';

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-backup-restore-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createDb(dbPath: string, value: string): void {
  const db = new Database(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT NOT NULL)');
  db.exec(`DELETE FROM t; INSERT INTO t (v) VALUES ('${value}')`);
  db.close();
}

function readValue(dbPath: string): string {
  const db = new Database(dbPath);
  try {
    const row = db.query('SELECT v FROM t').get() as { v: string };
    return row.v;
  } finally {
    db.close();
  }
}

describe('BackupManager 恢复演练（ST-2）', () => {
  it('备份 → 修改 → restore：SQLite 数据回到备份时点', () => {
    const dir = newDir();
    const dbPath = join(dir, 'app.db');
    createDb(dbPath, 'before');

    const manager = new BackupManager({ backupDir: dir, enabled: false });
    manager.registerDatabase({ name: 'app', dbPath });
    const backup = manager.backupDatabase('app');
    expect(backup.success).toBe(true);
    expect(existsSync(backup.backupPath)).toBe(true);

    createDb(dbPath, 'after');
    expect(readValue(dbPath)).toBe('after');

    const restored = manager.restore('app');
    expect(restored.success).toBe(true);
    expect(restored.backupPath).toBe(backup.backupPath);
    expect(readValue(dbPath)).toBe('before');
  });

  it('无可用备份 ⇒ 返回失败且不覆盖当前库', () => {
    const dir = newDir();
    const dbPath = join(dir, 'app.db');
    createDb(dbPath, 'keep');
    const manager = new BackupManager({ backupDir: dir, enabled: false });
    manager.registerDatabase({ name: 'app', dbPath });

    const restored = manager.restore('app');
    expect(restored.success).toBe(false);
    expect(restored.error).toContain('没有可用的备份文件');
    expect(readValue(dbPath)).toBe('keep');
  });
});
