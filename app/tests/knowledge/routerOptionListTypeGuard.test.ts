/**
 * Issue #1153：KnowledgeRouter/UnifiedSearchService options.tags/domains 非数组归一化。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { UnifiedSearchService } from '@openliri/knowledge/search/UnifiedSearchService';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';
import { resetRuleStoreScopedForTest } from '@openliri/knowledge/rule/RuleStore';
import { resetRecordStoreScopedForTest } from '@openliri/knowledge/record/RecordStore';
import { resetSourceChunkStoreScopedForTest } from '@openliri/knowledge/source/SourceChunkStore';
import type { FileDocEntry } from '@openliri/docs/FileDocsProvider';

const dataDir = mkdtempSync(join(tmpdir(), 'kb-router-list-data-'));
const previousDataDir = process.env.LIRI_DATA_DIR;
let home: string;
let previousOverride: string | null;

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

function makeRouter(): KnowledgeRouter {
  const entries: FileDocEntry[] = [
    {
      relativePath: 'domains/botany/wiki/a.md',
      title: 'Botany A',
      content: 'needle content a',
      category: '测试',
      fileName: 'a.md',
      tags: ['t1'],
    },
    {
      relativePath: 'domains/coding/wiki/b.md',
      title: 'Coding B',
      content: 'needle content b',
      category: '测试',
      fileName: 'b.md',
      tags: ['t2'],
    },
  ];
  return new KnowledgeRouter(new MockDocsProvider(entries) as never);
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-router-list-home-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

afterAll(() => {
  resetRuleStoreScopedForTest();
  resetRecordStoreScopedForTest();
  resetSourceChunkStoreScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('检索 options.tags/domains 列表类型归一化', () => {
  it('字符串 tags/domains 正常过滤；searchBucketed 不降级', async () => {
    const router = makeRouter();
    await router.buildIndex();

    const tagStr = await router.search('needle', { tags: 't1' as never });
    expect(tagStr.map((r) => r.docPath)).toEqual(['domains/botany/wiki/a.md']);
    const tagArr = await router.search('needle', { tags: ['t1'] });
    expect(tagArr.map((r) => r.docPath)).toEqual(['domains/botany/wiki/a.md']);

    const domStr = await router.search('needle', {
      domains: 'botany' as never,
    });
    expect(domStr.map((r) => r.docPath)).toEqual(['domains/botany/wiki/a.md']);
    const domArr = await router.search('needle', { domains: ['botany'] });
    expect(domArr.map((r) => r.docPath)).toEqual(['domains/botany/wiki/a.md']);

    const principal: Principal = {
      tenantId: `tags-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      userId: 'alice',
      roles: ['user'],
    };
    const service = new UnifiedSearchService(router);
    const bucketed = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', { tags: 't1' as never })
    );
    expect(bucketed.degraded).toEqual([]);
    expect(bucketed.docs.map((d) => d.docPath)).toEqual([
      'domains/botany/wiki/a.md',
    ]);
  });
});
