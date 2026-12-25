/**
 * UnifiedSearchService 降级可观测性回归（P1-18）
 */
import { describe, it, expect } from 'bun:test';
import { UnifiedSearchService } from '@openliri/knowledge/search/UnifiedSearchService';

describe('UnifiedSearchService 降级标记', () => {
  it('router 抛错时 docs 桶标记为 degraded 而非静默空结果', async () => {
    const router = {
      search: async () => {
        throw new Error('router unavailable');
      },
    };
    const service = new UnifiedSearchService(router as never);

    const result = await service.searchBucketed('query', {
      limit: 1,
      ruleLimit: 1,
      faqLimit: 1,
      recordLimit: 1,
      sourceLimit: 1,
    });

    expect(result.docs).toEqual([]);
    expect(result.degraded).toContain('docs');
  });
});
