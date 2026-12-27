/**
 * GitHub #863：cleanupExpiredMemories 移除已删除记忆的摘要缓存。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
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

describe('cleanupExpiredMemories 摘要缓存清理（#863）', () => {
  it('过期删除后 recentSummaryCache 不再包含该 id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-cleanup-cache-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'expired memory content',
      metadata: createMemoryMetadata({
        name: 'expired',
        type: 'decision',
        expiresAt: new Date(Date.now() - 60_000),
      }),
    });
    await manager.getAllMemories();
    const internal = manager as unknown as {
      cacheWarmupPromise: Promise<void> | null;
      refreshSummaryCache(): Promise<void>;
    };
    for (let i = 0; i < 100 && internal.cacheWarmupPromise; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await internal.refreshSummaryCache();
    expect(
      manager.recentSummaryCache?.memories.some((m) => m.id === created.id)
    ).toBe(true);

    const cleaned = await manager.cleanupExpiredMemories();
    expect(cleaned).toBe(1);
    const cachedIds =
      manager.recentSummaryCache?.memories.map((m) => m.id) ?? [];
    expect(cachedIds).not.toContain(created.id);
  });
});
