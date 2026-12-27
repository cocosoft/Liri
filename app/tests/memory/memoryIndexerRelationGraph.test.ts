/**
 * GitHub #237：MemoryIndexer 重索引倒排清理 + MemoryRelationGraph 反向边去重/限流/序列化类型保留。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryIndexer } from '@openliri/infra/memory/indexer/MemoryIndexer';
import { MemoryRelationGraph } from '@openliri/infra/memory/utils/MemoryRelationGraph';

function entry(id: string, tags: string[], type: string) {
  return {
    memoryId: id,
    tags,
    type,
    createdAt: 1,
    updatedAt: 1,
    contentHash: 'h',
    contentPreview: 'preview',
  };
}

describe('MemoryIndexer 重索引清理（#237）', () => {
  it('同 id 重索引后旧 tag/type 倒排不再返回该条', () => {
    const indexer = new MemoryIndexer();
    indexer.index(entry('m', ['a'], 'note'));
    indexer.index(entry('m', ['b'], 'decision'));

    expect(indexer.getByTag('a')).toHaveLength(0);
    expect(indexer.getByType('note')).toHaveLength(0);
    expect(indexer.getByTag('b').map((e) => e.memoryId)).toEqual(['m']);
    expect(indexer.getByType('decision').map((e) => e.memoryId)).toEqual(['m']);
    expect(indexer.getStats().byTag).toEqual({ b: 1 });
  });
});

describe('MemoryRelationGraph 边一致性（#237）', () => {
  const rel = {
    sourceId: 'a',
    targetId: 'b',
    relationType: 'tag' as const,
    strength: 0.5,
    createdAt: 1,
  };

  it('重复 add 更新同一正向/反向边，不堆叠重复反向边', () => {
    const graph = new MemoryRelationGraph();
    graph.addRelation(rel);
    graph.addRelation({ ...rel, strength: 0.9 });

    expect(graph.getDirectRelations('a')).toHaveLength(1);
    expect(graph.getReverseRelations('b')).toHaveLength(1);
    expect(graph.getReverseRelations('b')[0].strength).toBe(0.9);
  });

  it('正向达到上限时拒绝新增，不产生单边反向边', () => {
    const graph = new MemoryRelationGraph(3, 2);
    graph.addRelation(rel);
    graph.addRelation({ ...rel, targetId: 'c' });
    graph.addRelation({ ...rel, targetId: 'd' });

    expect(graph.getDirectRelations('a')).toHaveLength(2);
    expect(graph.getReverseRelations('d')).toHaveLength(0);
  });

  it('serialize 保留同对节点的不同 relationType 关系', () => {
    const graph = new MemoryRelationGraph();
    graph.addRelation(rel);
    graph.addRelation({ ...rel, relationType: 'content' });

    const serialized = graph.serialize();
    const betweenAB = serialized.filter(
      (r) => r.sourceId === 'a' && r.targetId === 'b'
    );
    expect(betweenAB).toHaveLength(2);
    expect(new Set(betweenAB.map((r) => r.relationType))).toEqual(
      new Set(['tag', 'content'])
    );
  });
});
