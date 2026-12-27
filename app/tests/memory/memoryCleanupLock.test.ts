/**
 * GitHub #606：cleanupExpiredMemories 纳入跨进程写锁，等待持锁方释放。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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

describe('清理路径写锁覆盖（#606）', () => {
  it('持锁期间 cleanup 等待，释放后完成；并发 update/delete 不死锁且索引一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-cleanup-lock-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);

    const lock = await acquireMemoryWriteLock(dir);
    let cleanedDone = false;
    const cleaning = manager.cleanupExpiredMemories().then((value) => {
      cleanedDone = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(cleanedDone).toBe(false);
    await lock.release();
    await cleaning;
    expect(cleanedDone).toBe(true);

    const a = await manager.createMemory({
      content: 'cleanup lock alpha',
      metadata: createMemoryMetadata({ name: 'a', type: 'decision' }),
    });
    const b = await manager.createMemory({
      content: 'cleanup lock beta',
      metadata: createMemoryMetadata({ name: 'b', type: 'decision' }),
    });
    await Promise.all([
      manager.updateMemory(a.id, { content: 'cleanup lock alpha updated' }),
      manager.deleteMemory(b.id),
    ]);
    const all = await manager.getAllMemories();
    expect(all.map((m) => m.id)).toEqual([a.id]);
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });
});
