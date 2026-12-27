/**
 * Issue #485：KnowledgeConfig.summarize 补全全部配置项。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';

describe('KnowledgeConfig.summarize 完整字段', () => {
  it('默认摘要包含全部配置项，更新后值正确', () => {
    const cfg = new KnowledgeConfig();
    const def = cfg.summarize();
    expect(def).toContain('search.knowledgeDocBoost: 0.5');
    expect(def).toContain('linter.maxIssues: 100');
    expect(def).toContain('scheduler.runOnStart: false');
    expect(def).toContain('compiler.minPagesPerFile: 2');
    expect(def).toContain('compiler.qualityLintThreshold: 3');
    expect(def).toContain('ocrEnabled: false');

    cfg.update({
      search: { knowledgeDocBoost: 0.9 } as never,
      linter: { maxIssues: 20 } as never,
      scheduler: { runOnStart: true } as never,
      compiler: {
        minPagesPerFile: 3,
        maxPagesPerFile: 9,
        qualityLintThreshold: 2,
      } as never,
      ocrEnabled: true,
      vectorStore: { type: 'jsonl', topK: 8, minScore: 0.4 },
    });
    const updated = cfg.summarize();
    expect(updated).toContain('search.knowledgeDocBoost: 0.9');
    expect(updated).toContain('linter.maxIssues: 20');
    expect(updated).toContain('scheduler.runOnStart: true');
    expect(updated).toContain('compiler.minPagesPerFile: 3');
    expect(updated).toContain('compiler.maxPagesPerFile: 9');
    expect(updated).toContain('compiler.qualityLintThreshold: 2');
    expect(updated).toContain('ocrEnabled: true');
    expect(updated).toContain('vectorStore.type: jsonl');
    expect(updated).toContain('vectorStore.topK: 8');
    expect(updated).toContain('vectorStore.minScore: 0.4');
  });
});
