/**
 * GitHub #324：MemoryAgingService 年龄触发、evict 门禁、保护口径一致。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryAgingService } from '@openliri/infra/memory/services/MemoryAging';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

function makeMemory(
  id: string,
  ageDays: number,
  overrides: Partial<Memory['metadata']> = {}
): Memory {
  const created = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  return {
    id,
    content: `content ${id}`,
    metadata: createMemoryMetadata({
      name: id,
      type: 'user_fact',
      createdAt: created,
      updatedAt: created,
      ...overrides,
    }),
    createdAt: created,
    updatedAt: created,
  };
}

describe('MemoryAgingService 生命周期（#324）', () => {
  it('仅年龄超过 maxAgeDays 时 needsAging 返回 true', () => {
    const service = new MemoryAgingService({
      maxAgeDays: 30,
      maxEntries: 1000,
      maxTotalSize: 1024 * 1024 * 1024,
      enableCountCheck: true,
      enableSizeCheck: true,
      enableAgeCheck: true,
    });
    service.register(makeMemory('old', 100));
    expect(service.needsAging()).toBe(true);
  });

  it('未超限时 evict 不删除任何记忆（即使 eviction score >= 0.3）', () => {
    const service = new MemoryAgingService({
      maxAgeDays: 90,
      maxEntries: 1000,
      maxTotalSize: 1024 * 1024 * 1024,
      enableCountCheck: true,
      enableSizeCheck: true,
      enableAgeCheck: true,
    });
    service.register(makeMemory('young', 20));
    const result = service.evict();
    expect(result.evicted).toEqual([]);
    expect(result.kept).toContain('young');
    expect(service.size()).toBe(1);
  });

  it('threshold=0 时 pinned 记忆不进入 expiring', () => {
    const service = new MemoryAgingService();
    service.register(makeMemory('pinned', 100, { isPinned: true }));
    expect(service.getExpiringMemories(0)).toEqual([]);
  });
});
