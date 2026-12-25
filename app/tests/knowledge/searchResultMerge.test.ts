/**
 * 搜索结果合并回归（P2-12）：limit/offset/minScore/去重/排序统一生效。
 */
import { describe, it, expect } from 'bun:test';
import { mergeSearchResults } from '@openliri/knowledge/tools/KnowledgeSearchTool';
import type { KnowledgeRoute } from '@openliri/docs/knowledge-types';

function route(docPath: string, score: number): KnowledgeRoute {
  return {
    docPath,
    title: docPath,
    score,
    category: 'x',
    snippet: docPath,
    matchType: 'keyword',
    isKnowledgeDoc: false,
  };
}

describe('mergeSearchResults', () => {
  it('去重取高分、按分数排序并正确应用 offset/limit/minScore', () => {
    const primary = [route('a.md', 0.8), route('b.md', 0.5)];
    const extra = [route('a.md', 0.9), route('c.md', 0.9), route('d.md', 0.9)];

    const result = mergeSearchResults(primary, extra, {
      limit: 2,
      offset: 1,
      minScore: 0.6,
    });

    expect(result.map((r) => r.docPath)).toEqual(['c.md', 'd.md']);
    expect(result[0]!.score).toBe(0.9);
  });

  it('extra 分数低于 minScore 时被过滤', () => {
    const result = mergeSearchResults([], [route('a.md', 0.2)], {
      limit: 5,
      offset: 0,
      minScore: 0.5,
    });
    expect(result).toEqual([]);
  });
});
