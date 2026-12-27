/**
 * Issue #105：KnowledgeRouter 缓存键需包含 domains，图谱扩展结果需按 docPath 去重。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';
import type { FileDocsProvider } from '@openliri/docs/FileDocsProvider';
import type { FileDocEntry } from '@openliri/docs/FileDocsProvider';

class MockDocsProvider {
  constructor(private entries: FileDocEntry[]) {}

  async buildIndex(): Promise<FileDocEntry[]> {
    return this.entries;
  }

  async loadDoc(docPath: string): Promise<FileDocEntry | null> {
    return this.entries.find((e) => e.relativePath === docPath) ?? null;
  }

  async search(): Promise<FileDocEntry[]> {
    return this.entries;
  }

  async getDocsByCategory(): Promise<FileDocEntry[]> {
    return this.entries;
  }

  getDocsRoots(): string[] {
    return ['/mock/knowledge'];
  }

  async clearCache(): Promise<void> {}
}

function entry(
  title: string,
  content: string,
  path: string,
  category = '测试'
): FileDocEntry {
  return {
    relativePath: path,
    title,
    content,
    category,
    fileName: path.split('/').pop() ?? `${title}.md`,
  };
}

function makeRouter(
  entries: FileDocEntry[],
  graph?: { queryEdges: () => Promise<unknown[]> }
): KnowledgeRouter {
  return new KnowledgeRouter(
    new MockDocsProvider(entries) as unknown as FileDocsProvider,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    graph as never
  );
}

describe('KnowledgeRouter 搜索缓存键包含 domains', () => {
  it('同一查询切换 domains 过滤不命中错误缓存', async () => {
    const router = makeRouter([
      entry(
        '编码文档',
        'sharedKeyword coding content',
        'domains/coding/wiki/a.md'
      ),
      entry(
        '植物文档',
        'sharedKeyword botany content',
        'domains/botany/wiki/b.md'
      ),
    ]);
    await router.buildIndex();

    const coding = await router.search('sharedKeyword', {
      maxResults: 5,
      domains: ['coding'],
    });
    expect(coding.length).toBeGreaterThan(0);
    expect(coding.every((r) => r.docPath.startsWith('domains/coding/'))).toBe(
      true
    );

    const botany = await router.search('sharedKeyword', {
      maxResults: 5,
      domains: ['botany'],
    });
    expect(botany.length).toBeGreaterThan(0);
    expect(botany.every((r) => r.docPath.startsWith('domains/botany/'))).toBe(
      true
    );
  });
});

describe('KnowledgeRouter 图谱扩展结果去重', () => {
  it('多个图谱实体命中同一文档时结果只返回一条', async () => {
    const doc = entry(
      '图谱目标',
      'concept:foo-bar entity:baz-qux',
      'wiki/graph-target.md'
    );
    const router = makeRouter([doc], {
      queryEdges: async () => [
        {
          from: 'concept:foo-bar',
          to: 'entity:baz-qux',
          type: 'related',
        },
      ],
    });
    await router.buildIndex();

    const results = await router.search('alpha', { maxResults: 10 });
    const targets = results.filter((r) => r.docPath === 'wiki/graph-target.md');
    expect(targets).toHaveLength(1);
  });
});
