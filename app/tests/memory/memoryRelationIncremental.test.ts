/**
 * GitHub #439：关系图写路径增量维护（create/update 即时生效，无需等维护）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { memoryRelationGraph } from '@openliri/infra/memory/utils/MemoryRelationGraph';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { MemoryManagerImpl as ManagerType } from '@openliri/infra/memory/MemoryManager';

const dirs: string[] = [];

function hasEdge(a: string, b: string): boolean {
  return memoryRelationGraph
    .getDirectRelations(a)
    .some((e) => e.targetId === b);
}

async function waitForSummaryCache(manager: ManagerType): Promise<void> {
  const internal = manager as unknown as {
    recentSummaryCache: unknown;
    refreshSummaryCache(): Promise<void>;
  };
  for (let i = 0; i < 100 && !internal.recentSummaryCache; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!internal.recentSummaryCache) await internal.refreshSummaryCache();
  expect(internal.recentSummaryCache).toBeTruthy();
}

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

describe('关系图增量维护（#439）', () => {
  it('create/update 即时更新 tag 边，无需 runMaintenancePass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-rel-incremental-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const a = await manager.createMemory({
      content: 'alpha incremental relation',
      metadata: createMemoryMetadata({
        name: 'a',
        type: 'decision',
        tags: ['inc-shared'],
      }),
    });
    await waitForSummaryCache(manager);

    const b = await manager.createMemory({
      content: 'beta incremental relation',
      metadata: createMemoryMetadata({
        name: 'b',
        type: 'decision',
        tags: ['inc-shared'],
      }),
    });
    expect(hasEdge(a.id, b.id)).toBe(true);

    await manager.updateMemory(b.id, {
      metadata: { ...b.metadata, tags: ['inc-other'] },
    });
    expect(hasEdge(a.id, b.id)).toBe(false);
    expect(hasEdge(b.id, a.id)).toBe(false);

    await manager.updateMemory(a.id, {
      metadata: { ...a.metadata, tags: ['inc-other'] },
    });
    expect(hasEdge(a.id, b.id)).toBe(true);

    await manager.deleteMemory(a.id);
    expect(hasEdge(a.id, b.id)).toBe(false);
    expect(hasEdge(b.id, a.id)).toBe(false);
  });
});
