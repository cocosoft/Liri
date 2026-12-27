/**
 * Issue #1481：KnowledgeGraph addEdge/queryEdges 入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

let dir: string;
let graph: KnowledgeGraph;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-graph-input-guards-'));
  graph = new KnowledgeGraph(join(dir, 'graph.db'));
});

afterEach(async () => {
  await graph.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeGraph 入参守卫', () => {
  it('addEdge 非对象/空端点报 invalid edge；queryEdges 非字符串过滤忽略', async () => {
    await graph.addEdge({ from: 'a', to: 'b', type: 'rel' });

    await expect(graph.addEdge(null as never)).rejects.toThrow(/invalid edge/i);
    await expect(
      graph.addEdge({ from: '', to: 'b', type: 'rel' } as never)
    ).rejects.toThrow(/invalid edge/i);
    expect(await graph.queryEdges({})).toHaveLength(1);

    const edges = await graph.queryEdges({
      from: {} as never,
      to: 123 as never,
      domain: [] as never,
      entityId: {} as never,
    });
    expect(edges).toHaveLength(1);

    const byFrom = await graph.queryEdges({ from: 'a' });
    expect(byFrom).toHaveLength(1);
  });
});
