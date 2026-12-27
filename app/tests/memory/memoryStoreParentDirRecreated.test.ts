/**
 * GitHub #484：flush 时父目录缺失由 writeFileAtomic 重建，不再静默丢写。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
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

describe('MemoryStore 父目录重建（#484）', () => {
  it('saveMemory 后删除 global 目录，flushBatch 重建目录并落盘可读', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-parent-recreated-'));
    dirs.push(dir);
    const store = new MemoryStoreImpl(dir);
    const now = new Date();
    const memory: Memory = {
      id: 'parent-recreated',
      content: 'content after parent removed',
      metadata: createMemoryMetadata({ name: 'pr', type: 'user_fact' }),
      createdAt: now,
      updatedAt: now,
    };
    await store.saveMemory(memory);
    rmSync(join(dir, 'global'), { recursive: true, force: true });

    await store.flushBatch();

    const readBack = await store.readMemory(memory.id);
    expect(readBack?.content).toBe('content after parent removed');
    const state = store.getFlushState();
    expect(state.pendingCount).toBe(0);
    expect(state.lastFailure).toBeNull();
  });
});
