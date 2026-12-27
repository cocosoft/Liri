/**
 * Issue #536：KnowledgeConfig.toJSON 返回快照需与实例隔离。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';

describe('KnowledgeConfig.toJSON 隔离', () => {
  it('修改返回快照不影响实例，实例更新不影响旧快照', () => {
    const cfg = new KnowledgeConfig();
    cfg.update({
      vectorStore: { type: 'jsonl', topK: 8, minScore: 0.4 },
    });
    const snap = cfg.toJSON();
    snap.search.keywordWeight = 999;
    snap.linter.staleDays = 1;
    snap.scheduler.intervalMs = 1;
    snap.compiler.maxPagesPerFile = 1;
    snap.vectorStore!.topK = 1;

    expect(cfg.search.keywordWeight).toBe(0.4);
    expect(cfg.linter.staleDays).toBe(90);
    expect(cfg.scheduler.intervalMs).toBe(300_000);
    expect(cfg.compiler.maxPagesPerFile).toBe(8);
    expect(cfg.vectorStore?.topK).toBe(8);

    const snapshotBeforeUpdate = cfg.toJSON();
    cfg.update({
      search: {
        keywordWeight: 0.7,
        semanticWeight: 0.6,
        semanticThreshold: 0.3,
        knowledgeDocBoost: 0.5,
      },
    });
    expect(snapshotBeforeUpdate.search.keywordWeight).toBe(0.4);
    expect(cfg.search.keywordWeight).toBe(0.7);
  });
});
