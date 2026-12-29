/**
 * GitHub #370：维护期按 tags 重建关系图，检索可扩展关联记忆，删除同步清理边。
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

describe('关系图生产者（#370）', () => {
  it('维护期按 tag 建边，检索可扩展关联记忆，删除同步移除正反向边', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-relation-producer-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const seed = await manager.createMemory({
      content: 'alpha relation seed',
      metadata: createMemoryMetadata({
        name: 'seed',
        type: 'decision',
        tags: ['rel-tag-shared'],
      }),
    });
    const neighbor = await manager.createMemory({
      content: 'beta relation neighbor',
      metadata: createMemoryMetadata({
        name: 'neighbor',
        type: 'decision',
        tags: ['rel-tag-shared'],
      }),
    });
    await manager.createMemory({
      content: 'gamma unrelated',
      metadata: createMemoryMetadata({
        name: 'other',
        type: 'decision',
        tags: ['rel-tag-other'],
      }),
    });

    await manager.runMaintenancePass();

    // 边方向按 memory id 字典序规范化（source < target），
    // 因此 seed 与 neighbor 的随机 id 大小关系不固定，需按无向关联断言。
    const relatedIds = memoryRelationGraph.getAllRelatedMemoryIds(seed.id);
    expect(relatedIds.has(neighbor.id)).toBe(true);

    const hits = await manager.getRelevantMemories('alpha', 5);
    expect(hits.map((m) => m.id)).toContain(neighbor.id);

    await manager.deleteMemory(seed.id);
    expect(memoryRelationGraph.getDirectRelations(seed.id)).toHaveLength(0);
    expect(
      memoryRelationGraph
        .getReverseRelations(neighbor.id)
        .some((e) => e.targetId === seed.id)
    ).toBe(false);
  });
});
