/**
 * GitHub #703：getMemoryUsageStats 不再冗余调用 getAllMemories 全量扫盘。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryPromptService } from '@openliri/infra/memory/services/MemoryPromptService';
import type { Memory } from '@openliri/infra/memory/types/Memory';

describe('MemoryPromptService 使用统计（#703）', () => {
  it('只依赖 getMemoryStats，不调用 getAllMemories', async () => {
    let getAllCalled = false;
    const manager = {
      getMemoryStats: async () => ({
        total: 2,
        byType: { decision: 2 } as never,
        recent: 1,
        totalSize: 100,
      }),
      getAllMemories: async (): Promise<Memory[]> => {
        getAllCalled = true;
        throw new Error('unexpected full scan');
      },
    };
    const service = new MemoryPromptService(manager);
    const usage = await service.getMemoryUsageStats();
    expect(usage).toEqual({
      totalMemories: 2,
      memoryTypes: { decision: 2 } as never,
      recentMemories: 1,
      averageMemorySize: 50,
    });
    expect(getAllCalled).toBe(false);
  });
});
