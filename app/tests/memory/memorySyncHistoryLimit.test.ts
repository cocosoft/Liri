/**
 * GitHub #1252：getHistory(limit) 遵守显式 0/负值，不返回全部历史。
 */
import { describe, expect, it } from 'bun:test';
import {
  MemorySyncService,
  type SyncRecord,
} from '@openliri/infra/memory/MemorySyncService';

function record(id: string, startedAt: number): SyncRecord {
  return {
    id,
    providerId: 'p',
    status: 'idle',
    startedAt,
    completedAt: startedAt + 1,
    entriesCount: 0,
  };
}

describe('MemorySyncService getHistory limit 边界（#1252）', () => {
  it('limit=0/-1 返回空，未传返回全部，limit=1 返回 1 条', () => {
    const service = new MemorySyncService();
    const addToHistory = (
      service as unknown as { addToHistory(r: SyncRecord): void }
    ).addToHistory.bind(service);
    addToHistory(record('a', 1));
    addToHistory(record('b', 2));

    expect(service.getHistory(0)).toEqual([]);
    expect(service.getHistory(-1)).toEqual([]);
    expect(service.getHistory()).toHaveLength(2);
    expect(service.getHistory(1)).toHaveLength(1);
  });
});
