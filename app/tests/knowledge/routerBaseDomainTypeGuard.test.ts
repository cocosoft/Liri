/**
 * Issue #1198：KnowledgeRouter/UnifiedSearchService options.base/domain 非字符串归一。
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

const dataDir = mkdtempSync(join(tmpdir(), 'kb-router-base-data-'));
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
    },
    {
      relativePath: 'domains/coding/wiki/b.md',
      title: 'Coding B',
      content: 'needle content b',
      category: '测试',
      fileName: 'b.md',
    },
  ];
  return new KnowledgeRouter(new MockDocsProvider(entries) as never);
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-router-base-home-'));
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

describe('检索 options.base/domain 非字符串归一化', () => {
  it('非字符串 base/domain 视为未设置；合法 domain 过滤正常', async () => {
    const router = makeRouter();
    await router.buildIndex();

    expect(await router.search('needle', { base: 123 as never })).toHaveLength(
      2
    );
    expect(
      await router.search('needle', { domain: 123 as never })
    ).toHaveLength(2);
    expect(
      (await router.search('needle', { domain: 'botany' })).map(
        (r) => r.docPath
      )
    ).toEqual(['domains/botany/wiki/a.md']);

    const principal: Principal = {
      tenantId: `base-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      userId: 'alice',
      roles: ['user'],
    };
    const service = new UnifiedSearchService(router);
    const bucketed = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', { base: 123 as never })
    );
    expect(bucketed.docs).toHaveLength(2);
  });
});
