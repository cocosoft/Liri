/**
 * GitHub #246：MemoryStore 删除/归档释放 DriftDetector 快照，定时器 unref。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { getMemoryDriftDetector } from '@openliri/infra/memory/MemoryDriftDetector';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const dirs: string[] = [];
const stores: MemoryStoreImpl[] = [];

function makeStore(): { dir: string; store: MemoryStoreImpl } {
  const dir = mkdtempSync(join(tmpdir(), 'memory-resource-cleanup-'));
  dirs.push(dir);
  const store = new MemoryStoreImpl(dir, join(dir, 'app.db'));
  stores.push(store);
  return { dir, store };
}

function makeMemory(id: string): Memory {
  const now = new Date();
  return {
    id,
    content: `content ${id}`,
    metadata: createMemoryMetadata({ name: id, type: 'user_fact' }),
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(async () => {
  while (stores.length > 0)
    await stores
      .pop()!
      .close()
      .catch(() => {});
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('MemoryStore 资源释放（#246）', () => {
  it('delete / archive 后 DriftDetector 不再持有对应文件快照', async () => {
    const { dir, store } = makeStore();
    const detector = getMemoryDriftDetector();

    const a = makeMemory('resource-delete');
    await store.saveMemory(a);
    await store.flushBatch();
    const pathA = join(dir, 'global', 'resource-delete.md');
    expect(detector.getTrackedFiles()).toContain(pathA);
    await store.deleteMemory(a.id);
    expect(detector.getTrackedFiles()).not.toContain(pathA);

    const b = makeMemory('resource-archive');
    await store.saveMemory(b);
    await store.flushBatch();
    const pathB = join(dir, 'global', 'resource-archive.md');
    expect(detector.getTrackedFiles()).toContain(pathB);
    await store.archiveMemory(b.id);
    expect(detector.getTrackedFiles()).not.toContain(pathB);
  });

  it('批量写定时器与失败重试定时器均 unref（不阻止进程退出）', async () => {
    const { dir, store } = makeStore();
    await store.saveMemory(makeMemory('timer-unref'));
    const batchTimer = (
      store as unknown as { batchTimer: { hasRef?: () => boolean } | null }
    ).batchTimer;
    expect(batchTimer?.hasRef?.()).toBe(false);

    // 制造 flush 失败以触发重试定时器
    const id = 'retry-timer-unref';
    await store.saveMemory(makeMemory(id));
    mkdirSync(join(dir, 'global', `${id}.md`), { recursive: true });
    await store.flushBatch();
    const retryTimer = (
      store as unknown as {
        flushRetryTimer: { hasRef?: () => boolean } | null;
      }
    ).flushRetryTimer;
    expect(retryTimer?.hasRef?.()).toBe(false);
  });
});
