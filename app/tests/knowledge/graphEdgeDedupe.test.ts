/**
 * 图谱边去重回归（P1-15）：同一事实重复抽取不得累积多条边。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

let dir: string;
let graph: KnowledgeGraph;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-graph-dedupe-'));
  graph = new KnowledgeGraph(join(dir, 'kg.db'));
  await graph.init();
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeGraph 边去重', () => {
  it('重复 addEdge 同一事实只保留一条边并复用 edge_id', async () => {
    const input = {
      from: 'd:person:alice',
      to: 'd:org:acme',
      type: 'works_for',
      direction: 'directed' as const,
      domain: 'd',
      attributes: { strength: 5 },
    };

    const first = await graph.addEdge(input);
    const second = await graph.addEdge(input);

    expect(second.id).toBe(first.id);
    const rows = await graph.queryEdges({ domain: 'd', limit: 10 });
    expect(rows).toHaveLength(1);
  });
});
