/**
 * KnowledgeGraph.queryEdges direction 归一化回归（issue #2532）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

let dir: string;
let graph: KnowledgeGraph;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-graph-direction-'));
  graph = new KnowledgeGraph(join(dir, 'kg.db'));
  await graph.init();
  await graph.addEdge({ from: 'a:kind:a', to: 'b:kind:b', type: 'related' });
  await graph.addEdge({ from: 'c:kind:c', to: 'a:kind:a', type: 'related' });
  await graph.addEdge({ from: 'x:kind:x', to: 'y:kind:y', type: 'related' });
});

afterEach(async () => {
  await graph.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后交给系统清理
  }
});

describe('KnowledgeGraph.queryEdges direction 白名单（issue #2532）', () => {
  it('非法 direction 按默认 outgoing 仍按 entityId 过滤', async () => {
    const edges = await graph.queryEdges({
      entityId: 'a:kind:a',
      direction: 'sideways' as never,
    });
    expect(edges.map((e) => `${e.from}->${e.to}`)).toEqual([
      'a:kind:a->b:kind:b',
    ]);
  });

  it('大小写归一：OUTGOING/INCOMING/BOTH 生效', async () => {
    const outgoing = await graph.queryEdges({
      entityId: 'a:kind:a',
      direction: 'OUTGOING' as never,
    });
    expect(outgoing.map((e) => e.to)).toEqual(['b:kind:b']);

    const incoming = await graph.queryEdges({
      entityId: 'a:kind:a',
      direction: 'INCOMING' as never,
    });
    expect(incoming.map((e) => e.from)).toEqual(['c:kind:c']);

    const both = await graph.queryEdges({
      entityId: 'a:kind:a',
      direction: 'BOTH' as never,
    });
    expect(both).toHaveLength(2);
  });
});
