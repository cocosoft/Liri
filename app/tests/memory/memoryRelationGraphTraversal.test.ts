/**
 * GitHub #1161：关系图递归遍历不包含起点自身，includeReverse 支持多跳反向。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryRelationGraph } from '@openliri/infra/memory/utils/MemoryRelationGraph';

function edge(sourceId: string, targetId: string) {
  return {
    sourceId,
    targetId,
    relationType: 'tag' as const,
    strength: 1,
    createdAt: 1,
  };
}

describe('MemoryRelationGraph 递归遍历（#1161）', () => {
  it('环 A↔B 查询 A 不返回 A 自身', () => {
    const graph = new MemoryRelationGraph();
    graph.addRelation(edge('A', 'B'));
    graph.addRelation(edge('B', 'A'));
    const related = graph.getRelatedMemories('A', { maxDepth: 2 });
    expect(related.has('A')).toBe(false);
    expect(related.has('B')).toBe(true);
  });

  it('链 C→B→A 查 A：includeReverse 多跳找到 C，关闭反向时为空', () => {
    const graph = new MemoryRelationGraph();
    graph.addRelation(edge('C', 'B'));
    graph.addRelation(edge('B', 'A'));
    const withReverse = graph.getRelatedMemories('A', {
      includeReverse: true,
      maxDepth: 2,
    });
    expect(withReverse.has('B')).toBe(true);
    expect(withReverse.has('C')).toBe(true);
    const withoutReverse = graph.getRelatedMemories('A', {
      includeReverse: false,
      maxDepth: 2,
    });
    expect(withoutReverse.size).toBe(0);
  });
});
