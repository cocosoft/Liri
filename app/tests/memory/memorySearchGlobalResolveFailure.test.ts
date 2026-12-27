/**
 * GitHub #1060：searchMemory 全局记忆 resolver 抛错应降级为 fallback，不导致整次检索 reject。
 */
import { describe, expect, it } from 'bun:test';
import { searchMemory } from '@openliri/infra/memory/services/MemorySearchService';

describe('searchMemory 全局 resolver 抛错降级（#1060）', () => {
  it('scope=global 时 resolveGlobalMemory 抛错返回 fallback 而非 reject', async () => {
    const outcome = await searchMemory(
      { scope: 'global', query: 'x' },
      {
        resolveGlobalMemory: async () => {
          throw new Error('boom');
        },
      }
    );
    expect(outcome.hits).toEqual([]);
    expect(outcome.fallbackReasons).toContain('global-search-failed');
  });

  it('scope=all 时保留会话命中并记录 global-search-failed', async () => {
    const outcome = await searchMemory(
      { scope: 'all', query: 'x', sessionId: 'sess-1' },
      {
        resolveSessionMemory: async () => ({
          searchMemory: async () => [
            { content: 'session hit', type: 'note', timestamp: '' },
          ],
          getMemoryContext: () => '',
        }),
        resolveTeamMemory: async () => ({
          search: async () => [],
        }),
        resolveGlobalMemory: async () => {
          throw new Error('boom');
        },
      }
    );
    expect(outcome.hits.map((h) => h.content)).toEqual(['session hit']);
    expect(outcome.fallbackReasons).toContain('global-search-failed');
  });
});
