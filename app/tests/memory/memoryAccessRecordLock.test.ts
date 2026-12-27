/**
 * GitHub #781：recordMemoryAccess 纳入写锁，不覆盖并发 metadata 更新。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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

describe('recordMemoryAccess 写锁与并发保留（#781）', () => {
  it('持锁期间等待；期间并发改 tags 不被旧 memory 覆盖', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-access-lock-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'access v1',
      metadata: createMemoryMetadata({
        name: 'access',
        type: 'decision',
        tags: ['old'],
      }),
    });
    await manager.getAllMemories();

    const lock = await acquireMemoryWriteLock(dir);
    let done = false;
    const pending = manager.recordMemoryAccess([created.id]).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);

    const base = await manager.getMemory(created.id);
    const now = new Date();
    const store = manager.getStore();
    await store.saveMemory({
      ...base!,
      metadata: { ...base!.metadata, tags: ['new'], updatedAt: now },
      updatedAt: now,
    });
    await store.flushBatch();

    await lock.release();
    await pending;
    expect(done).toBe(true);
    const final = await manager.getMemory(created.id);
    expect(final?.metadata.tags).toEqual(['new']);
    expect(final?.metadata.accessCount).toBe(1);
  });
});
