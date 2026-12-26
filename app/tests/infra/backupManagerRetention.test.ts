import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BackupManager } from '../../../packages/infra/src/monitoring/backup/BackupManager';

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-backup-retention-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeBackups(dir: string, count: number, size = 100): string[] {
  const backupDir = join(dir, 'app');
  mkdirSync(backupDir, { recursive: true });
  const files: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const file = join(backupDir, `app-2026-01-0${i + 1}T00-00-00-000Z.db`);
    writeFileSync(file, 'x'.repeat(size));
    const t = new Date(Date.UTC(2026, 0, i + 1));
    utimesSync(file, t, t);
    files.push(file);
  }
  return files;
}

describe('BackupManager 容量/数量保留', () => {
  it('总容量超限时仅保留最新且在预算内的备份（至少保留最新 1 份）', () => {
    const dir = newDir();
    const files = makeBackups(dir, 5, 100);
    const manager = new BackupManager({
      backupDir: dir,
      maxBackups: 10,
      maxTotalBytes: 250,
      enabled: false,
    });
    manager.registerDatabase({ name: 'app', dbPath: join(dir, 'app.db') });
    const [result] = manager.cleanup('app');
    expect(result.deletedCount).toBe(3);
    expect(result.remainingCount).toBe(2);
    expect(result.freedBytes).toBe(300);
    expect(existsSync(files[4])).toBe(true);
    expect(existsSync(files[3])).toBe(true);
    expect(existsSync(files[2])).toBe(false);
    expect(existsSync(files[0])).toBe(false);
  });

  it('数量上限仍生效；单份超过容量预算也保留最新一份', () => {
    const dir = newDir();
    const files = makeBackups(dir, 4, 100);
    const manager = new BackupManager({
      backupDir: dir,
      maxBackups: 2,
      maxTotalBytes: 1000,
      enabled: false,
    });
    manager.registerDatabase({ name: 'app', dbPath: join(dir, 'app.db') });
    const [result] = manager.cleanup('app');
    expect(result.remainingCount).toBe(2);
    expect(existsSync(files[3])).toBe(true);
    expect(existsSync(files[2])).toBe(true);
    const dir2 = newDir();
    const big = makeBackups(dir2, 3, 500);
    const manager2 = new BackupManager({
      backupDir: dir2,
      maxBackups: 10,
      maxTotalBytes: 100,
      enabled: false,
    });
    manager2.registerDatabase({ name: 'app', dbPath: join(dir2, 'app.db') });
    const [result2] = manager2.cleanup('app');
    expect(result2.remainingCount).toBe(1);
    expect(existsSync(big[2])).toBe(true);
  });
});
