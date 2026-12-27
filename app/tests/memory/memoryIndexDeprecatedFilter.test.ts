/**
 * GitHub #248：MemoryStore.updateMemoryIndex 直接调用时也应排除 deprecatedBy 记忆。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const dirs: string[] = [];

function makeMemory(
  id: string,
  overrides: Partial<Memory['metadata']> = {}
): Memory {
  const now = new Date();
  return {
    id,
    content: `content ${id}`,
    metadata: createMemoryMetadata({
      name: id,
      type: 'decision',
      ...overrides,
    }),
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

describe('MEMORY.md 直接重建过滤 deprecatedBy（#248）', () => {
  it('不传 snapshot 时 deprecated 记忆不进顶层索引，active 仍保留', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-index-deprecated-'));
    dirs.push(dir);
    const store = new MemoryStoreImpl(dir);
    await store.saveMemory(makeMemory('active-memory'));
    await store.saveMemory(
      makeMemory('deprecated-memory', { deprecatedBy: 'active-memory' })
    );
    await store.flushBatch();

    await store.updateMemoryIndex();
    const index = readFileSync(join(dir, 'global', 'MEMORY.md'), 'utf-8');
    expect(index).toContain('active-memory.md');
    expect(index).not.toContain('deprecated-memory.md');
  });
});
