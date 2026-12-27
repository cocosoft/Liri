/**
 * GitHub #1188：type 过滤存在时不走 transcript 兜底（transcript 无记忆类型）。
 */
import { describe, expect, it } from 'bun:test';
import { searchMemory } from '@openliri/infra/memory/services/MemorySearchService';

function makeDeps(counter: { transcriptCalls: number }) {
  return {
    resolveSessionMemory: async () => ({
      searchMemory: async () => [],
      getMemoryContext: () => '',
    }),
    searchTranscript: async () => {
      counter.transcriptCalls += 1;
      return [{ entries: [{ role: 'user', content: 'raw transcript' }] }];
    },
  };
}

describe('searchMemory transcript 兜底与 type 过滤（#1188）', () => {
  it('指定 type 且记忆零命中时不调用 transcript、不返回无类型片段', async () => {
    const counter = { transcriptCalls: 0 };
    const outcome = await searchMemory(
      {
        scope: 'session',
        sessionId: 'sess-1',
        query: 'x',
        type: 'decision',
      },
      makeDeps(counter)
    );
    expect(outcome.hits).toEqual([]);
    expect(counter.transcriptCalls).toBe(0);
  });

  it('未指定 type 时仍走 transcript 兜底', async () => {
    const counter = { transcriptCalls: 0 };
    const outcome = await searchMemory(
      { scope: 'session', sessionId: 'sess-1', query: 'x' },
      makeDeps(counter)
    );
    expect(counter.transcriptCalls).toBe(1);
    expect(outcome.hits.map((h) => h.content)).toEqual(['raw transcript']);
  });
});
