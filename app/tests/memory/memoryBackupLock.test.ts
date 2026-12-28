/**
 * GitHub #807：backupMemoryData 纳入跨进程写锁。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { acquireMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('backupMemoryData 写锁（#807）', () => {
  it('持锁期间备份等待，释放后完成并生成备份目录', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-backup-lock-'));
    dirs.push(root);
    const dir = join(root, 'memory');
    const manager = new MemoryManagerImpl(dir);
    await manager.createMemory({
      content: 'backup lock content',
      metadata: createMemoryMetadata({ name: 'b', type: 'decision' }),
    });
    await manager.getAllMemories();

    const backupDir = join(root, 'backups');
    const lock = await acquireMemoryWriteLock(dir);
    let done = false;
    const pending = manager.backupMemoryData(backupDir).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(done).toBe(false);
    await lock.release();
    await pending;
    expect(done).toBe(true);
    const backups = readdirSync(backupDir);
    expect(backups.some((name) => name.startsWith('memory_backup_'))).toBe(
      true
    );
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });
});
