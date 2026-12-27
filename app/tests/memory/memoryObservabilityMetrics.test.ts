/**
 * GitHub #356：Codex 式记忆可观测指标（读取命中/写入丢弃/检索命中/引用计数）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeManager(): MemoryManagerImpl {
  const dir = mkdtempSync(join(tmpdir(), 'memory-observability-'));
  dirs.push(dir);
  return new MemoryManagerImpl(dir);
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

describe('记忆可观测指标（#356）', () => {
  it('写入成功/精确去重/密钥拒收计数', async () => {
    const manager = makeManager();
    const created = await manager.createMemory({
      content: 'alpha observability memory',
      metadata: createMemoryMetadata({ name: 'obs', type: 'user_fact' }),
    });

    const internal = manager as unknown as {
      recentSummaryCache: unknown;
    };
    for (let i = 0; i < 50 && !internal.recentSummaryCache; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(internal.recentSummaryCache).toBeTruthy();
    await manager.createMemory({
      content: 'alpha observability memory',
      metadata: createMemoryMetadata({ name: 'dup', type: 'user_fact' }),
    });

    await expect(
      manager.createMemory({
        content: 'key sk-proj-abcdefghijklmnopqrstuvwxyz123456',
        metadata: createMemoryMetadata({ name: 'bad', type: 'user_fact' }),
      })
    ).rejects.toThrow();

    const snapshot = manager.getMemoryObservability();
    expect(snapshot.writes.attempted).toBe(3);
    expect(snapshot.writes.succeeded).toBe(1);
    expect(snapshot.writes.rejectedDuplicates).toBe(1);
    expect(snapshot.writes.rejectedSecrets).toBe(1);

    // 读取命中/未命中
    await manager.getMemory(created.id);
    await manager.getMemory('missing-id');
    expect(manager.getMemoryObservability().reads).toEqual({
      total: 2,
      hits: 1,
      misses: 1,
    });
  });

  it('检索命中/空与 access 记录计数，snapshot 拷贝隔离', async () => {
    const manager = makeManager();
    const created = await manager.createMemory({
      content: 'alpha observability searchable content',
      metadata: createMemoryMetadata({ name: 'alpha', type: 'decision' }),
    });

    const hits = await manager.getRelevantMemories('alpha', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(manager.getMemoryObservability().access.recorded).toBe(1);
    await manager.recordMemoryAccess([created.id, 'missing-id']);

    const snapshot = manager.getMemoryObservability();
    expect(snapshot.searches.total).toBe(1);
    expect(snapshot.searches.withResults).toBe(1);
    expect(snapshot.access.recorded).toBe(2);

    const emptyManager = makeManager();
    expect(await emptyManager.getRelevantMemories('nothing-here', 5)).toEqual(
      []
    );
    expect(emptyManager.getMemoryObservability().searches).toEqual({
      total: 1,
      withResults: 0,
      empty: 1,
    });

    snapshot.searches.total = 999;
    expect(manager.getMemoryObservability().searches.total).toBe(1);
  });
});
