/**
 * 图谱 schema 过滤回归（P1-14）
 *
 * 约束：
 * - schema 只有实体定义（无 edges 定义）时，不得丢弃全部关系；
 * - 关系类型必须在白名单匹配前先做规范化（如 works_at → works_for）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  getKnowledgeRuntime,
  registerKnowledgeRuntime,
} from '@openliri/knowledge/runtime';
import { extractGraph } from '@openliri/knowledge/graph/GraphExtractor';
import type { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

const originalRuntime = getKnowledgeRuntime();

beforeEach(() => {
  registerKnowledgeRuntime({
    ...originalRuntime,
    resolveModel: () => 'test-quick',
  });
});

afterEach(() => {
  registerKnowledgeRuntime(originalRuntime);
});

function fakeAi(edges: Array<Record<string, unknown>>) {
  return {
    generate: async () => ({
      content: JSON.stringify({ entities: [], edges }),
    }),
  } as unknown as Parameters<typeof extractGraph>[0];
}

function captureGraph() {
  const added: Array<{ type: string; from: string; to: string }> = [];
  const graph = {
    addEdge: async (edge: { type: string; from: string; to: string }) => {
      added.push({ type: edge.type, from: edge.from, to: edge.to });
    },
  } as unknown as KnowledgeGraph;
  return { graph, added };
}

describe('extractGraph schema 过滤', () => {
  it('只有实体 schema（edges 为空）时保留关系', async () => {
    const schema = {
      entities: new Map([
        [
          'person',
          { kind: 'person', displayName: '人', description: '', fields: {} },
        ],
      ]),
      edges: new Map(),
    };
    const { graph, added } = captureGraph();

    const result = await extractGraph(
      fakeAi([
        {
          from: 'd:person:alice',
          to: 'd:org:acme',
          type: 'related_to',
          description: '',
          strength: 5,
        },
      ]),
      graph,
      'content',
      'd',
      schema as unknown as Parameters<typeof extractGraph>[4]
    );

    expect(result?.edges).toHaveLength(1);
    expect(added).toHaveLength(1);
    expect(added[0]!.type).toBe('related_to');
  });

  it('endpoints.from/to 为 * 通配时保留关系（issue #2254）', async () => {
    const schema = {
      entities: new Map([
        [
          'person',
          { kind: 'person', displayName: '人', description: '', fields: {} },
        ],
      ]),
      edges: new Map([
        [
          'related_to',
          {
            type: 'related_to',
            displayName: '相关',
            endpoints: { from: '*', to: '*' },
            direction: 'directed',
          },
        ],
      ]),
    };
    const { graph, added } = captureGraph();
    const result = await extractGraph(
      fakeAi([
        {
          from: 'd:person:alice',
          to: 'd:org:acme',
          type: 'related_to',
          description: '',
          strength: 5,
        },
      ]),
      graph,
      'content',
      'd',
      schema as unknown as Parameters<typeof extractGraph>[4]
    );
    expect(result?.edges).toHaveLength(1);
    expect(added).toHaveLength(1);
    expect(added[0]!.type).toBe('related_to');
  });

  it('works_at 先规范化为 works_for 再匹配 schema 白名单', async () => {
    const schema = {
      entities: new Map([
        [
          'person',
          { kind: 'person', displayName: '人', description: '', fields: {} },
        ],
        [
          'org',
          { kind: 'org', displayName: '组织', description: '', fields: {} },
        ],
      ]),
      edges: new Map([
        [
          'works_for',
          {
            type: 'works_for',
            displayName: '任职于',
            endpoints: { from: 'person', to: 'org' },
            direction: 'directed',
          },
        ],
      ]),
    };
    const { graph, added } = captureGraph();

    const result = await extractGraph(
      fakeAi([
        {
          from: 'd:person:alice',
          to: 'd:org:acme',
          type: 'works_at',
          description: '',
          strength: 5,
        },
      ]),
      graph,
      'content',
      'd',
      schema as unknown as Parameters<typeof extractGraph>[4]
    );

    expect(result?.edges).toHaveLength(1);
    expect(added).toHaveLength(1);
    expect(added[0]!.type).toBe('works_for');
  });

  it('schema edge 缺少 endpoints 时按通配处理不抛错（issue #2276）', async () => {
    const schema = {
      entities: new Map([
        [
          'person',
          { kind: 'person', displayName: '人', description: '', fields: {} },
        ],
        [
          'org',
          { kind: 'org', displayName: '组织', description: '', fields: {} },
        ],
      ]),
      edges: new Map([
        ['related_to', { type: 'related_to', displayName: '关联' }],
      ]),
    };
    const { graph, added } = captureGraph();
    const result = await extractGraph(
      fakeAi([
        {
          from: 'd:person:alice',
          to: 'd:org:acme',
          type: 'related_to',
          description: '',
          strength: 5,
        },
      ]),
      graph,
      'content',
      'd',
      schema as unknown as Parameters<typeof extractGraph>[4]
    );
    expect(result?.edges).toHaveLength(1);
    expect(added).toHaveLength(1);
    expect(added[0]!.type).toBe('related_to');
  });
});
