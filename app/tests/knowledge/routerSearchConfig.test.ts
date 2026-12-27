/**
 * Issue #214：KnowledgeRouter 配置生效与 knowledgeDocBoost 不再硬编码。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';
import { keywordSearchRoutes } from '@openliri/knowledge/search/routerKeyword';

describe('KnowledgeRouter 搜索配置', () => {
  it('configure 注入 knowledgeConfig 后刷新 hybridConfig 四字段', () => {
    const router = new KnowledgeRouter([] as never);
    router.configure({
      knowledgeConfig: new KnowledgeConfig({
        search: {
          keywordWeight: 0.7,
          semanticWeight: 0.3,
          semanticThreshold: 0.45,
          knowledgeDocBoost: 0.9,
        },
      }),
    });
    const cfg = (
      router as unknown as {
        hybridConfig: {
          keywordWeight: number;
          semanticWeight: number;
          semanticThreshold: number;
          knowledgeDocBoost: number;
        };
      }
    ).hybridConfig;
    expect(cfg.keywordWeight).toBe(0.7);
    expect(cfg.semanticWeight).toBe(0.3);
    expect(cfg.semanticThreshold).toBe(0.45);
    expect(cfg.knowledgeDocBoost).toBe(0.9);
  });

  it('keywordSearchRoutes 使用传入的 knowledgeDocBoost 计算知识文档得分', () => {
    const results = keywordSearchRoutes(
      {
        docs: [
          {
            docPath: 'default/k.md',
            title: 'K',
            category: 'default',
            content: 'alpha',
            isKnowledgeDoc: true,
          },
        ],
        tokenIndex: new Map(),
        knownUsernames: [],
        knowledgeDocBoost: 0.9,
      },
      'alpha',
      5,
      0,
      { onlyKnowledge: true }
    );
    expect(results[0]?.score).toBeCloseTo(1.1, 5);
  });
});
