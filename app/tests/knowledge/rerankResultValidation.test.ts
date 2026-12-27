/**
 * Issue #1461：RerankService 结果 index/topN 校验。
 */
import { describe, expect, it } from 'bun:test';
import {
  getKnowledgeRuntime,
  registerKnowledgeRuntime,
} from '@openliri/knowledge/runtime';
import { rerankDocs } from '@openliri/knowledge/RerankService';

describe('RerankService 结果校验', () => {
  it('过滤非法 index；topN=0 不调用 provider；正常重排不回归', async () => {
    const original = getKnowledgeRuntime();
    let calls = 0;
    let results: Array<{ index: number; relevanceScore: number }> = [];
    try {
      registerKnowledgeRuntime({
        resolveModel: () => 'm',
        getProviderByModel: () => ({
          rerank: async () => {
            calls++;
            return { results, model: 'm' };
          },
        }),
      } as never);

      results = [
        { index: 99, relevanceScore: 0.9 },
        { index: 0, relevanceScore: 0.5 },
        { index: -1, relevanceScore: 0.3 },
      ];
      const docs = [{ id: 'a', content: 'A', score: 0.1 }];
      const out = await rerankDocs('q', docs, 2);
      expect(out).toHaveLength(1);
      expect(out[0]?.id).toBe('a');
      expect(out[0]?.score).toBe(0.5);

      results = [];
      expect(await rerankDocs('q', docs, 2)).toEqual([]);

      const before = calls;
      expect(await rerankDocs('q', docs, 0)).toEqual([]);
      expect(calls).toBe(before);

      results = [{ index: 0, relevanceScore: 0.8 }];
      const ok = await rerankDocs('q', docs, 1);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.score).toBe(0.8);
    } finally {
      registerKnowledgeRuntime(original);
    }
  });
});
