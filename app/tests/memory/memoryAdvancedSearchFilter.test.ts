/**
 * GitHub #355：advancedSearchMemories query + 后置过滤不得因固定 100 条截断漏掉匹配项。
 */
import { describe, expect, it } from 'bun:test';
import { advancedSearchMemories } from '@openliri/infra/memory/services/MemorySearchService';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

describe('advancedSearchMemories 后置过滤（#355）', () => {
  it('符合条件的记忆排在 100 名之后仍能返回 limit 条', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const memories: Memory[] = Array.from({ length: 150 }, (_, i) => ({
      id: `m${i}`,
      content: `alpha memory ${i}`,
      metadata: createMemoryMetadata({
        name: `m${i}`,
        type: i < 100 ? 'user_fact' : 'decision',
      }),
      createdAt: now,
      updatedAt: now,
    }));
    const globalSource = {
      getRelevantMemories: async (_query: string, limit = 10) =>
        memories.slice(0, limit),
      getAllMemories: async () => memories,
    };

    const results = await advancedSearchMemories(
      { query: 'alpha', type: 'decision', limit: 5 },
      { resolveGlobalMemory: async () => globalSource }
    );

    expect(results).toHaveLength(5);
    expect(results.every((m) => m.metadata.type === 'decision')).toBe(true);
  });
});
