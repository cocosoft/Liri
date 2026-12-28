/**
 * GitHub #198：记忆写入后摘要缓存增量更新，缓存预热后不再全量扫盘。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import {
  applyRecentSummaryCacheMutation,
  type RecentSummaryCache,
} from '@openliri/infra/memory/services/MemorySummarizer';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-summary-cache-'));
  dirs.push(dir);
  return dir;
}

function mem(id: string, content: string): Memory {
  const now = new Date();
  return {
    id,
    content,
    metadata: createMemoryMetadata({ name: id, type: 'user_fact' }),
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('摘要缓存增量更新（#198）', () => {
  it('upsert/remove/clear 在内存中维护摘要与计数', () => {
    let cache: RecentSummaryCache | null = {
      memories: [mem('a', 'alpha content')],
      summaries: ['[a] alpha content'],
      totalCount: 1,
    };
    cache = applyRecentSummaryCacheMutation(cache, {
      kind: 'upsert',
      memory: mem('b', 'beta content'),
    });
    expect(cache?.totalCount).toBe(2);
    expect(cache?.summaries.some((s) => s.includes('beta content'))).toBe(true);

    cache = applyRecentSummaryCacheMutation(cache, {
      kind: 'upsert',
      memory: mem('a', 'alpha updated'),
    });
    expect(cache?.totalCount).toBe(2);
    expect(cache?.summaries.some((s) => s.includes('alpha updated'))).toBe(
      true
    );

    cache = applyRecentSummaryCacheMutation(cache, { kind: 'remove', id: 'b' });
    expect(cache?.totalCount).toBe(1);
    expect(cache?.summaries.some((s) => s.includes('beta content'))).toBe(
      false
    );

    cache = applyRecentSummaryCacheMutation(cache, { kind: 'clear' });
    expect(cache?.totalCount).toBe(0);
    expect(cache?.memories).toEqual([]);
  });

  it('缓存预热后 create/update/delete 不再触发 getAllMemories 全量扫描', async () => {
    const manager = new MemoryManagerImpl(makeDir());
    // 隔离顶层索引重建定时器，聚焦摘要缓存行为
    (
      manager as unknown as { markMemoriesChanged(): void }
    ).markMemoriesChanged = () => {};

    const created = await manager.createMemory({
      content: '初始记忆内容',
      metadata: createMemoryMetadata({ name: 'a', type: 'user_fact' }),
    });
    const all = await manager.getAllMemories();
    manager.recentSummaryCache = {
      memories: all,
      summaries: [],
      totalCount: all.length,
    };

    const originalGetAll = manager.getAllMemories.bind(manager);
    let getAllCalls = 0;
    manager.getAllMemories = async () => {
      getAllCalls += 1;
      return originalGetAll();
    };

    const createdB = await manager.createMemory({
      content: '新增记忆内容',
      metadata: createMemoryMetadata({ name: 'b', type: 'user_fact' }),
    });
    expect(getAllCalls).toBe(0);
    expect(
      manager.recentSummaryCache?.memories.some((m) => m.id === createdB.id)
    ).toBe(true);

    await manager.updateMemory(created.id, { content: '更新后的内容' });
    expect(getAllCalls).toBe(0);
    expect(
      manager.recentSummaryCache?.summaries.some((s) =>
        s.includes('更新后的内容')
      )
    ).toBe(true);

    await manager.deleteMemory(createdB.id);
    expect(getAllCalls).toBe(0);
    expect(
      manager.recentSummaryCache?.memories.some((m) => m.id === createdB.id)
    ).toBe(false);
  });
});
