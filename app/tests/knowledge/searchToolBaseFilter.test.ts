/**
 * Issue #336：knowledge_search 支持按 base 过滤检索。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';
import { KnowledgeSearchTool } from '@openliri/knowledge/tools/KnowledgeSearchTool';

let home: string;
let previousOverride: string | null;

function makeProvider() {
  const root = join(home, 'knowledge');
  const entries = [
    {
      relativePath: 'default/a.md',
      title: 'A',
      content: 'needle default content',
      category: 'default',
      tags: [],
      fileName: 'a.md',
      source: join(root, 'default', 'a.md'),
    },
    {
      relativePath: 'other/b.md',
      title: 'B',
      content: 'needle other content',
      category: 'other',
      tags: [],
      fileName: 'b.md',
      source: join(root, 'other', 'b.md'),
    },
    {
      relativePath: 'root.md',
      title: 'Root',
      content: 'needle root content',
      category: '根目录',
      tags: [],
      fileName: 'root.md',
      source: join(root, 'root.md'),
    },
  ];
  return {
    buildIndex: async () => entries,
    loadDoc: async () => null,
    search: async () => entries,
    getDocsByCategory: async () => entries,
    getDocsRoots: () => [root],
  };
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-search-base-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  mkdirSync(join(home, 'knowledge', 'other'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('knowledge_search base 过滤', () => {
  it('Router 按 base 过滤并保留缺省全部', async () => {
    const router = new KnowledgeRouter(makeProvider() as never);
    await router.buildIndex();

    const def = await router.search('needle', {
      base: 'default',
      maxResults: 10,
    });
    expect(def.map((r) => r.docPath)).toEqual(['default/a.md']);

    const root = await router.search('needle', {
      base: '根目录',
      maxResults: 10,
    });
    expect(root.map((r) => r.docPath)).toEqual(['root.md']);

    const all = await router.search('needle', { maxResults: 10 });
    expect(all.map((r) => r.docPath).sort()).toEqual([
      'default/a.md',
      'other/b.md',
      'root.md',
    ]);
  });

  it('KnowledgeSearchTool base 参数透传并过滤结果', async () => {
    const router = new KnowledgeRouter(makeProvider() as never);
    await router.buildIndex();
    const tool = new KnowledgeSearchTool(router);
    const result = await tool.execute(
      { query: 'needle', base: 'default', limit: 10 },
      {} as never
    );
    expect(
      (result.data as Array<{ docPath: string }>).map((r) => r.docPath)
    ).toEqual(['default/a.md']);
  });
});
