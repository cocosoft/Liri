/**
 * Issue #1690：KnowledgeGraph.parseEntityId 入参守卫。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

describe('KnowledgeGraph.parseEntityId 守卫', () => {
  it('非字符串返回 null；合法 ID 解析不回归', () => {
    expect(KnowledgeGraph.parseEntityId(null as never)).toBeNull();
    expect(KnowledgeGraph.parseEntityId(123 as never)).toBeNull();
    expect(
      KnowledgeGraph.parseEntityId('botany:species:venus_flytrap')
    ).toEqual({
      domain: 'botany',
      kind: 'species',
      slug: 'venus_flytrap',
    });
  });
});
