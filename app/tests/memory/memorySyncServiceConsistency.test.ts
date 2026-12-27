/**
 * GitHub #252：MemorySyncService 预取 limit 缓存、sync 上限、last sync 记录。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { MemorySyncService } from '@openliri/infra/memory/MemorySyncService';
import {
  getExternalMemoryProviderRegistry,
  type ExternalMemoryEntry,
  type ExternalMemoryProvider,
} from '@openliri/infra/memory/providers/ExternalMemoryProvider';

const providerIds: string[] = [];

function makeEntries(count: number): ExternalMemoryEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `e${i}`,
    content: `entry ${i}`,
    tags: [],
    priority: count - i,
    createdAt: 0,
    updatedAt: 0,
    metadata: {},
  }));
}

function makeProvider(id: string, count = 10): ExternalMemoryProvider {
  providerIds.push(id);
  return {
    id,
    displayName: id,
    initialize: async () => {},
    fetchAllMemories: async () => makeEntries(count),
    fetchMemoryById: async () => null,
    syncMemories: async () => {},
    healthCheck: async () => true,
    shutdown: async () => {},
  };
}

afterEach(() => {
  const registry = getExternalMemoryProviderRegistry();
  while (providerIds.length > 0) registry.unregister(providerIds.pop()!);
});

describe('MemorySyncService 一致性（#252）', () => {
  it('小 limit 预热后大 limit 重新预取；聚合结果不超过请求上限', async () => {
    const provider = makeProvider('sync-limit-provider', 10);
    const registry = getExternalMemoryProviderRegistry();
    registry.register(provider);

    const aggregated = await registry.fetchAllFromAllProviders({ limit: 2 });
    expect(aggregated).toHaveLength(2);

    const service = new MemorySyncService({ prefetchIntervalMs: 60_000 });
    const first = await service.prefetchAll(2);
    expect(first).toHaveLength(2);
    const larger = await service.prefetchAll(6);
    expect(larger).toHaveLength(6);
    const smaller = await service.prefetchAll(3);
    expect(smaller).toHaveLength(3);
  });

  it('sync 单源条目数不超过 maxEntriesPerSync，getLastSyncForProvider 返回最近记录', async () => {
    const provider = makeProvider('sync-history-provider', 10);
    getExternalMemoryProviderRegistry().register(provider);
    const service = new MemorySyncService({ maxEntriesPerSync: 3 });

    const first = (await service.syncAll())[0];
    expect(first.entriesCount).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = (await service.syncAll())[0];

    expect(service.getLastSyncForProvider(provider.id)?.id).toBe(second.id);
    expect(service.getLastSyncForProvider(provider.id)?.id).not.toBe(first.id);
  });
});
