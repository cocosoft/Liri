/**
 * Issue #573：KnowledgeConfig.update 返回值需与实例隔离。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';

describe('KnowledgeConfig.update 返回快照', () => {
  it('修改返回值不影响实例状态', () => {
    const cfg = new KnowledgeConfig();
    const result = cfg.update({
      search: {
        keywordWeight: 0.7,
        semanticWeight: 0.6,
        semanticThreshold: 0.3,
        knowledgeDocBoost: 0.5,
      },
      linter: { staleDays: 7, maxIssues: 10 },
    });
    result.search.keywordWeight = 999;
    result.linter.staleDays = 1;

    expect(cfg.search.keywordWeight).toBe(0.7);
    expect(cfg.linter.staleDays).toBe(7);
  });
});
