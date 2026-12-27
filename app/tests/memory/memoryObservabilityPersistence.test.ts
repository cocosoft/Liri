/**
 * GitHub #430：可观测快照维护期落盘、启动加载与损坏回退。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryObservabilityTracker,
  normalizeObservabilitySnapshot,
} from '@openliri/infra/memory/MemoryObservability';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-obs-persist-'));
  dirs.push(dir);
  return dir;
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

describe('可观测快照持久化（#430）', () => {
  it('维护期落盘后新 Manager 构造加载并保留计数', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'persist observability alpha',
      metadata: createMemoryMetadata({ name: 'persist', type: 'decision' }),
    });
    await manager.getMemory(created.id);
    await manager.getRelevantMemories('persist observability', 5);
    await manager.runMaintenancePass();

    const filePath = join(dir, 'memory-observability.json');
    expect(existsSync(filePath)).toBe(true);

    const reloaded = new MemoryManagerImpl(dir);
    const snapshot = reloaded.getMemoryObservability();
    expect(snapshot.writes.attempted).toBeGreaterThanOrEqual(1);
    expect(snapshot.writes.succeeded).toBeGreaterThanOrEqual(1);
    expect(snapshot.reads.hits).toBeGreaterThanOrEqual(1);
    expect(snapshot.searches.total).toBeGreaterThanOrEqual(1);
  });

  it('损坏 JSON 回退零值不抛错；restore/normalize 归一非法数值', () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'memory-observability.json'), '{not-json');
    const manager = new MemoryManagerImpl(dir);
    expect(manager.getMemoryObservability()).toEqual(
      normalizeObservabilitySnapshot(null)
    );

    const tracker = new MemoryObservabilityTracker();
    tracker.restore({
      reads: { total: -1, hits: '2', misses: Infinity },
      writes: { attempted: 3.9, succeeded: 'bad' },
    });
    const snapshot = tracker.snapshot();
    expect(snapshot.reads).toEqual({ total: 0, hits: 2, misses: 0 });
    expect(snapshot.writes.attempted).toBe(3);
    expect(snapshot.writes.succeeded).toBe(0);
  });
});
