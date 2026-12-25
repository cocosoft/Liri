/**
 * KnowledgeRouter RRF 混合结果融合（关键词 + 语义）。
 * 从 KnowledgeRouter 拆出的纯函数，保留原有值域归一并列打破与 hybrid 标记契约。
 */
import type { KnowledgeRoute } from '@openliri/docs';
import { reciprocalRankFusion, rrfMaxScore } from '@openliri/infra/utils/rrf';

export function mergeRrfResults(
  keywordResults: KnowledgeRoute[],
  semanticResults: KnowledgeRoute[],
  maxResults: number,
  weights: { keywordWeight: number; semanticWeight: number }
): KnowledgeRoute[] {
  const { keywordWeight, semanticWeight } = weights;
  const entries = reciprocalRankFusion({
    lists: [keywordResults, semanticResults],
    keyOf: (r) => r.docPath,
    weights: [keywordWeight, semanticWeight],
    prefer: 'last',
  });

  const keywordKeys = new Set(keywordResults.map((r) => r.docPath));
  const semanticKeys = new Set(semanticResults.map((r) => r.docPath));

  const maxTheoretical = rrfMaxScore([keywordWeight, semanticWeight]);
  const normalize = (raw: number): number =>
    maxTheoretical > 0 ? raw / maxTheoretical : raw;

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.isKnowledgeDoc !== b.item.isKnowledgeDoc) {
      return a.item.isKnowledgeDoc ? -1 : 1;
    }
    return 0;
  });

  return entries.slice(0, maxResults).map((e) => ({
    ...e.item,
    score: Math.round(normalize(e.score) * 10000) / 10000,
    matchType:
      keywordKeys.has(e.key) && semanticKeys.has(e.key)
        ? 'hybrid'
        : e.item.matchType,
  }));
}
