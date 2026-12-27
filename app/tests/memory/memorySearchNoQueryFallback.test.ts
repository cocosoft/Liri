/**
 * GitHub #450：searchMemory 无查询词分支捕获会话上下文异常并记录 fallback reason。
 */
import { describe, expect, it } from 'bun:test';
import { searchMemory } from '@openliri/infra/memory/services/MemorySearchService';

describe('searchMemory 无查询词会话失败降级（#450）', () => {
  it('session 上下文读取抛错不 reject，返回结构化的 fallbackReasons', async () => {
    const outcome = await searchMemory(
      { scope: 'session', query: '', sessionId: 's1' },
      {
        resolveSessionMemory: async () => {
          throw new Error('session memory boom');
        },
      }
    );

    expect(outcome.hits).toEqual([]);
    expect(outcome.fallbackReasons).toContain('query-required');
    expect(outcome.fallbackReasons).toContain('session-search-failed');
  });

  it('正常会话上下文仍返回 session hit', async () => {
    const outcome = await searchMemory(
      { scope: 'session', query: '', sessionId: 's1' },
      {
        resolveSessionMemory: async () => ({
          searchMemory: async () => [],
          getMemoryContext: () => 'session context text',
        }),
      }
    );

    expect(outcome.hits).toHaveLength(1);
    expect(outcome.hits[0].content).toBe('session context text');
    expect(outcome.hits[0].source).toBe('session');
  });
});
