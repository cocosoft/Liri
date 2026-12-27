/**
 * GitHub #301：setMemoryExpiry 统一走 updateMemory，时间双层同源、缓存同步。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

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

describe('setMemoryExpiry 持久化与缓存一致（#301）', () => {
  it('重新读盘后 metadata/top updatedAt 同源刷新且 expiresAt 持久化，摘要缓存同步', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-set-expiry-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const oldDate = new Date('2020-01-01T00:00:00.000Z');
    const memory: Memory = {
      id: 'expiry-legacy',
      content: 'expiry persistence content',
      metadata: createMemoryMetadata({
        name: 'expiry-legacy',
        type: 'user_fact',
        createdAt: oldDate,
        updatedAt: oldDate,
      }),
      createdAt: oldDate,
      updatedAt: oldDate,
    };
    await manager.getStore().saveMemory(memory);
    await manager.getStore().flushBatch();

    const internal = manager as unknown as {
      refreshSummaryCache(): Promise<void>;
      recentSummaryCache: { memories: Memory[] } | null;
    };
    await internal.refreshSummaryCache();

    const expiresAt = new Date('2030-01-01T00:00:00.000Z');
    const updated = await manager.setMemoryExpiry(memory.id, expiresAt);
    expect(updated.metadata.expiresAt?.getTime()).toBe(expiresAt.getTime());
    expect(updated.metadata.updatedAt?.getTime()).toBe(
      updated.updatedAt.getTime()
    );
    expect(updated.updatedAt.getTime()).toBeGreaterThan(oldDate.getTime());

    // 缓存中的对象也同步新 expiresAt
    const cached = internal.recentSummaryCache?.memories.find(
      (m) => m.id === memory.id
    );
    expect(cached?.metadata.expiresAt?.getTime()).toBe(expiresAt.getTime());

    // 落盘后重新读取
    await manager.getAllMemories();
    const fresh = await manager.getMemory(memory.id);
    expect(fresh?.metadata.expiresAt?.getTime()).toBe(expiresAt.getTime());
    expect(fresh?.metadata.updatedAt?.getTime()).toBe(
      updated.updatedAt.getTime()
    );
    expect(fresh?.updatedAt.getTime()).toBe(updated.updatedAt.getTime());
  });
});
