/**
 * GitHub #1077：带 query 按时间排序的高级检索需覆盖全部匹配候选。
 */
import { describe, expect, it } from 'bun:test';
import { advancedSearchMemories } from '@openliri/infra/memory/services/MemorySearchService';
import type { Memory } from '@openliri/infra/memory/types/Memory';

function makeMemory(index: number): Memory {
  const date = new Date(Date.UTC(2026, 0, 1 + index));
  return {
    id: `m${index}`,
    content: `memory ${index}`,
    metadata: {
      name: `m${index}`,
      description: '',
      type: 'reference',
      createdAt: date,
      updatedAt: date,
      tags: [],
    },
    createdAt: date,
    updatedAt: date,
  };
}

describe('advancedSearchMemories 时间排序（#1077）', () => {
  it('query + updatedAt asc 返回最旧两条且请求全量候选', async () => {
    const all = Array.from({ length: 120 }, (_, i) => makeMemory(i));
    let capturedLimit = 0;
    const outcome = await advancedSearchMemories(
      {
        query: 'memory',
        sortBy: 'updatedAt',
        sortOrder: 'asc',
        limit: 2,
      },
      {
        resolveGlobalMemory: async () => ({
          getAllMemories: async () => all,
          getRelevantMemories: async (_query, limit = 5) => {
            capturedLimit = limit;
            // 相关性排序：越新的 index 越靠前
            return [...all].reverse().slice(0, limit);
          },
        }),
      }
    );
    expect(capturedLimit).toBeGreaterThanOrEqual(all.length);
    expect(outcome.map((m) => m.id)).toEqual(['m0', 'm1']);
  });
});
