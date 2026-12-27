/**
 * Issue #645：GraphRAG 图扩展应匹配 {domain}:{kind}:{slug} 实体 ID。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-graph-expand-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeProvider() {
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  return {
    buildIndex: async () => [
      {
        relativePath: 'wiki/alpha.md',
        title: 'Alpha',
        content: 'alpha topic content',
        category: 'wiki',
        tags: [],
        fileName: 'alpha.md',
        source: join(root, 'wiki', 'alpha.md'),
      },
      {
        relativePath: 'wiki/beta.md',
        title: 'Beta',
        content: 'beta detail content',
        category: 'wiki',
        tags: [],
        fileName: 'beta.md',
        source: join(root, 'wiki', 'beta.md'),
      },
    ],
    loadDoc: async () => null,
    search: async () => [],
    getDocsByCategory: async () => [],
    getDocsRoots: () => [root],
  };
}

describe('GraphRAG 规范实体 ID 扩展', () => {
  it('通过 entitySuffix 命中规范 ID 边并匹配 slug 文档', async () => {
    const graph = new KnowledgeGraph(join(home, 'kg.db'));
    await graph.init();
    await graph.addEdge({
      from: 'coding:concept:alpha',
      to: 'coding:concept:beta',
      type: 'related',
      domain: 'coding',
    });

    const router = new KnowledgeRouter(
      makeProvider() as never,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      graph
    );
    await router.buildIndex();
    const results = await router.search('alpha', { maxResults: 10 });
    expect(results.map((r) => r.docPath)).toContain('wiki/beta.md');
  });
});
