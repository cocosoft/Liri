/**
 * GitHub #1201：create/update 的 tag 关联边必须在 saveRelationGraph 之前更新。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { memoryRelationGraph } from '@openliri/infra/memory/utils/MemoryRelationGraph';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

afterEach(() => {
  memoryRelationGraph.clear();
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('create/update 关联图持久化顺序（#1201）', () => {
  it('新建共享 tag 的记忆后重载关联图仍有边', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-relation-save-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const m1 = await manager.createMemory({
      content: 'shared tag memory one',
      metadata: createMemoryMetadata({
        name: 'one',
        type: 'reference',
        tags: ['shared'],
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
    const m2 = await manager.createMemory({
      content: 'shared tag memory two',
      metadata: createMemoryMetadata({
        name: 'two',
        type: 'reference',
        tags: ['shared'],
      }),
    });
    expect(memoryRelationGraph.serialize().length).toBeGreaterThan(0);

    memoryRelationGraph.clear();
    await manager.loadRelationGraph();
    const edges = memoryRelationGraph.serialize();
    expect(edges.length).toBeGreaterThan(0);
    expect(
      edges.some(
        (e) =>
          (e.sourceId === m1.id && e.targetId === m2.id) ||
          (e.sourceId === m2.id && e.targetId === m1.id)
      )
    ).toBe(true);
  });
});
