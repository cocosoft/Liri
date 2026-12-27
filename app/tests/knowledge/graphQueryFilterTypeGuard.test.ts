/**
 * Issue #1103：KnowledgeGraph.queryEdges 空 filters/非字符串 entitySuffix 不抛错。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';

let dir: string;
let graph: KnowledgeGraph;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-graph-filter-'));
  graph = new KnowledgeGraph(join(dir, 'kg.db'));
  await graph.init();
  await graph.addEdge({
    from: 'd:concept:a',
    to: 'd:concept:b',
    type: 'related',
    domain: 'd',
  });
});

afterEach(async () => {
  await graph.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeGraph.queryEdges 过滤参数收敛', () => {
  it('空 filters/非字符串 entitySuffix 不抛错，字符串过滤正常', async () => {
    expect(await graph.queryEdges(null as never)).toHaveLength(1);
    expect(await graph.queryEdges({ entitySuffix: 123 as never })).toHaveLength(
      1
    );
    expect(await graph.queryEdges({ entitySuffix: 'a' })).toHaveLength(1);
    expect(await graph.queryEdges({ entitySuffix: 'zzz' })).toHaveLength(0);
  });
});
