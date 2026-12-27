/**
 * GitHub #759：setMemoryExpiry 不再用锁外预读的旧 metadata 覆盖并发更新。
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

describe('setMemoryExpiry 并发 metadata 保留（#759）', () => {
  it('持锁期间并发更新 tags 不被旧 metadata 覆盖', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-expiry-race-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'v1',
      metadata: createMemoryMetadata({
        name: 'race',
        type: 'decision',
        tags: ['old'],
      }),
    });
    await manager.getAllMemories();

    const expiresAt = new Date(Date.now() + 60_000);
    const lock = await acquireMemoryWriteLock(dir);
    const pending = manager.setMemoryExpiry(created.id, expiresAt);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const base = await manager.getMemory(created.id);
    const now = new Date();
    const store = manager.getStore();
    await store.saveMemory({
      ...base!,
      content: 'v2',
      metadata: { ...base!.metadata, tags: ['new'], updatedAt: now },
      updatedAt: now,
    });
    await store.flushBatch();

    await lock.release();
    await pending;

    const final = await manager.getMemory(created.id);
    expect(final?.content).toBe('v2');
    expect(final?.metadata.tags).toEqual(['new']);
    expect(final?.metadata.expiresAt?.getTime()).toBe(expiresAt.getTime());
  });
});
