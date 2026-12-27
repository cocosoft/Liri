/**
 * GitHub #1246：prefetchAll(limit) 遵守显式 0/负值 limit，不退回默认上限。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { MemorySyncService } from '@openliri/infra/memory/MemorySyncService';
import {
  getExternalMemoryProviderRegistry,
  type ExternalMemoryProvider,
} from '@openliri/infra/memory/providers/ExternalMemoryProvider';

const providerIds: string[] = [];

afterEach(() => {
  const registry = getExternalMemoryProviderRegistry();
  while (providerIds.length > 0) registry.unregister(providerIds.pop()!);
});

function makeProvider(id: string): ExternalMemoryProvider {
  providerIds.push(id);
  return {
    id,
    displayName: id,
    initialize: async () => {},
    fetchAllMemories: async () =>
      Array.from({ length: 5 }, (_, i) => ({
        id: `e${i}`,
        content: `entry ${i}`,
        tags: [],
        priority: i,
        createdAt: 0,
        updatedAt: 0,
        metadata: {},
      })),
    fetchMemoryById: async () => null,
    syncMemories: async () => {},
    healthCheck: async () => true,
    shutdown: async () => {},
  };
}

describe('MemorySyncService prefetchAll limit 边界（#1246）', () => {
  it('limit=0/-1 返回空，limit=2 返回 2 条', async () => {
    getExternalMemoryProviderRegistry().register(makeProvider('prefetch-zero'));
    const service = new MemorySyncService({ prefetchIntervalMs: 60_000 });
    expect(await service.prefetchAll(0)).toEqual([]);
    expect(await service.prefetchAll(-1)).toEqual([]);
    expect(await service.prefetchAll(2)).toHaveLength(2);
  });
});
