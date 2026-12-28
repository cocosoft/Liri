/**
 * GitHub #497：stats 与 MCP memory_stats 暴露关系图统计。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { memoryRelationGraph } from '@openliri/infra/memory/utils/MemoryRelationGraph';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import { formatMemoryStatsText } from '../../src/entrypoints/mcp-memory';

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

describe('关系图统计暴露（#497）', () => {
  it('manager getMemoryRelationGraphStats 返回边统计，MCP stats 格式化携带', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-relation-stats-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    await manager.createMemory({
      content: 'alpha stats relation',
      metadata: createMemoryMetadata({
        name: 'a',
        type: 'decision',
        tags: ['stats-tag'],
      }),
    });
    await manager.createMemory({
      content: 'beta stats relation',
      metadata: createMemoryMetadata({
        name: 'b',
        type: 'decision',
        tags: ['stats-tag'],
      }),
    });
    await manager.runMaintenancePass();

    const relationGraph = manager.getMemoryRelationGraphStats();
    expect(relationGraph.totalRelations).toBeGreaterThanOrEqual(1);
    expect(relationGraph.relationTypeDistribution.tag).toBeGreaterThanOrEqual(
      1
    );

    const parsed = JSON.parse(
      formatMemoryStatsText(
        { total: 2, byType: { decision: 2 }, recent: 2, totalSize: 40 },
        undefined,
        undefined,
        relationGraph
      )
    );
    expect(parsed.stats.relationGraph.totalRelations).toBe(
      relationGraph.totalRelations
    );
  });
});
