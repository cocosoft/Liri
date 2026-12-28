/**
 * GitHub #830：restoreMemoryData 失效摘要缓存，恢复后不再注入幽灵记忆。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { cp } from 'node:fs/promises';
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

describe('restoreMemoryData 摘要缓存失效（#830）', () => {
  it('恢复仅含 m1 的备份后缓存中不再出现 m2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-restore-cache-'));
    dirs.push(root);
    const dir = join(root, 'memory');
    const manager = new MemoryManagerImpl(dir);
    const m1 = await manager.createMemory({
      content: 'm1 content',
      metadata: createMemoryMetadata({ name: 'm1', type: 'decision' }),
    });
    await manager.getAllMemories();
    const backupDir = join(root, 'backup');
    await cp(dir, backupDir, { recursive: true });

    const m2 = await manager.createMemory({
      content: 'm2 content',
      metadata: createMemoryMetadata({ name: 'm2', type: 'decision' }),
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
      manager.recentSummaryCache?.memories.some((m) => m.id === m2.id)
    ).toBe(true);

    await manager.restoreMemoryData(backupDir);
    const cachedIds =
      manager.recentSummaryCache?.memories.map((m) => m.id) ?? [];
    expect(cachedIds).not.toContain(m2.id);
    const all = await manager.getAllMemories();
    expect(all.map((m) => m.id)).toEqual([m1.id]);
  });
});
