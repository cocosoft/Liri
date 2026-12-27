/**
 * Issue #1179：addEdge direction 归一与重复边方向同步。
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
});

afterEach(async () => {
  await graph.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeGraph.addEdge direction 校验', () => {
  it('重复边更新同步 direction；非法 direction 归一为 directed', async () => {
    const first = await graph.addEdge({
      from: 'd:concept:a',
      to: 'd:concept:b',
      type: 'related',
      direction: 'directed',
      domain: 'd',
    });
    expect(first.direction).toBe('directed');

    const second = await graph.addEdge({
      from: 'd:concept:a',
      to: 'd:concept:b',
      type: 'related',
      direction: 'symmetric',
      domain: 'd',
    });
    expect(second.direction).toBe('symmetric');
    expect((await graph.getEdge(second.id))?.direction).toBe('symmetric');
    const queried = await graph.queryEdges({ domain: 'd' });
    expect(queried.find((e) => e.id === second.id)?.direction).toBe(
      'symmetric'
    );

    const invalid = await graph.addEdge({
      from: 'd:concept:c',
      to: 'd:concept:d',
      type: 'related',
      direction: 'sideways' as never,
      domain: 'd',
    });
    expect(invalid.direction).toBe('directed');
    expect((await graph.getEdge(invalid.id))?.direction).toBe('directed');
  });
});
