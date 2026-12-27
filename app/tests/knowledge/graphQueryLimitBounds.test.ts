/**
 * Issue #726：KnowledgeGraph.queryEdges limit 边界收敛。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

let dir: string;
let graph: KnowledgeGraph;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-graph-limit-'));
  graph = new KnowledgeGraph(join(dir, 'kg.db'));
  await graph.init();
  for (let i = 1; i <= 3; i++) {
    await graph.addEdge({
      from: `d:concept:a${i}`,
      to: `d:concept:b${i}`,
      type: 'related',
      domain: 'd',
    });
  }
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeGraph queryEdges limit 收敛', () => {
  it('负数钳制、NaN 回退默认、正常与未传正确', async () => {
    expect((await graph.queryEdges({ limit: -1 })).length).toBe(1);
    expect((await graph.queryEdges({ limit: 2 })).length).toBe(2);
    expect((await graph.queryEdges({ limit: Number.NaN })).length).toBe(3);
    expect((await graph.queryEdges({})).length).toBe(3);
  });
});
