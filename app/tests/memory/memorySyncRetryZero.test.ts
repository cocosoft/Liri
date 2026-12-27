/**
 * GitHub #1218：retryCount=0 表示不重试但至少应尝试一次同步。
 */
import { describe, expect, it } from 'bun:test';
import {
  MemorySyncService,
  type SyncRecord,
} from '@openliri/infra/memory/MemorySyncService';
import type { ExternalMemoryProvider } from '@openliri/infra/memory/providers/ExternalMemoryProvider';

describe('MemorySyncService retryCount=0（#1218）', () => {
  it('仍执行一次 fetch/sync 并返回 idle 记录', async () => {
    let fetchCalls = 0;
    let syncCalls = 0;
    const provider: ExternalMemoryProvider = {
      id: 'retry-zero',
      displayName: 'Retry Zero',
      initialize: async () => {},
      fetchAllMemories: async () => {
        fetchCalls += 1;
        return [
          {
            id: 'e1',
            content: 'entry',
            tags: [],
            priority: 1,
            createdAt: 0,
            updatedAt: 0,
            metadata: {},
          },
        ];
      },
      fetchMemoryById: async () => null,
      syncMemories: async () => {
        syncCalls += 1;
      },
      healthCheck: async () => true,
      shutdown: async () => {},
    };
    const service = new MemorySyncService({ retryCount: 0 });
    const record = await (
      service as unknown as {
        syncProvider(p: ExternalMemoryProvider): Promise<SyncRecord>;
      }
    ).syncProvider(provider);

    expect(fetchCalls).toBe(1);
    expect(syncCalls).toBe(1);
    expect(record.status).toBe('idle');
    expect(record.entriesCount).toBe(1);
  });
});
