/**
 * GitHub #790：runMaintenancePass 纳入跨进程写锁。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { acquireMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';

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

describe('runMaintenancePass 写锁覆盖（#790）', () => {
  it('持锁期间维护等待，释放后完成且无残留锁', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-maintenance-lock-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const lock = await acquireMemoryWriteLock(dir);

    let done = false;
    const pending = manager.runMaintenancePass().then((value) => {
      done = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(done).toBe(false);
    await lock.release();
    const result = await pending;
    expect(done).toBe(true);
    expect(result.total).toBe(0);
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });
});
