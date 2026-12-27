/**
 * GitHub #265：runMaintenancePass 去重删除后，recentSummaryCache 不再保留已删条目。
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

describe('维护去重同步摘要缓存（#265）', () => {
  it('删除重复项后缓存与全量记忆一致，不再含已删 id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-maintenance-cache-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const duplicateContent = '重复记忆 alpha 内容用于去重测试';
    const now = new Date();
    const makeMem = (id: string): Memory => ({
      id,
      content: duplicateContent,
      metadata: createMemoryMetadata({
        name: id,
        type: 'user_fact',
      }),
      createdAt: now,
      updatedAt: now,
    });
    // 直接经 store 落两条同文记忆，模拟历史遗留重复（避免 createMemory 精确去重拦截）
    await manager.getStore().saveMemory(makeMem('dup-a'));
    await manager.getStore().saveMemory(makeMem('dup-b'));
    await manager.getStore().flushBatch();

    const internal = manager as unknown as {
      refreshSummaryCache(): Promise<void>;
      recentSummaryCache: {
        memories: Array<{ id: string }>;
        summaries: string[];
        totalCount: number;
      } | null;
    };
    await internal.refreshSummaryCache();
    expect(internal.recentSummaryCache?.memories.length).toBe(2);

    const result = await manager.runMaintenancePass();
    expect(result.removed).toBe(1);

    const aliveIds = (await manager.getAllMemories()).map((m) => m.id);
    const cachedIds =
      internal.recentSummaryCache?.memories.map((m) => m.id) ?? [];
    expect(cachedIds.sort()).toEqual(aliveIds.sort());
    expect(cachedIds.length).toBe(1);
  });
});
