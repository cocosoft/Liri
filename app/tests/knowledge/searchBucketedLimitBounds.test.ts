/**
 * Issue #1134：searchBucketed limit 系列 NaN/负数收敛。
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
import { resetRuleStoreScopedForTest } from '@openliri/knowledge/rule/RuleStore';
import { resetRecordStoreScopedForTest } from '@openliri/knowledge/record/RecordStore';
import { resetSourceChunkStoreScopedForTest } from '@openliri/knowledge/source/SourceChunkStore';
import type { IKnowledgeSearch } from '@openliri/docs/knowledge-types';

const dataDir = mkdtempSync(join(tmpdir(), 'kb-bucket-limit-data-'));
const previousDataDir = process.env.LIRI_DATA_DIR;
let home: string;
let previousOverride: string | null;

function makePrincipal(): Principal {
  return {
    tenantId: `limit-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    userId: 'alice',
    roles: ['user'],
  };
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-bucket-limit-home-'));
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

describe('UnifiedSearchService.searchBucketed limit 收敛', () => {
  it('NaN/负数 limit 收敛且正常分桶不回归', async () => {
    const principal = makePrincipal();
    const route = {
      title: 'Doc 0',
      snippet: 'snippet 0',
      category: '测试',
      score: 0.9,
      matchType: 'keyword',
      docPath: 'default/doc-0.md',
      isKnowledgeDoc: true,
    };
    const router = {
      search: async (_q: string, opts?: { maxResults?: number }) => {
        const n = Number.isFinite(opts?.maxResults)
          ? Math.max(0, Math.floor(opts?.maxResults as number))
          : 0;
        return [route].slice(0, n);
      },
    } as unknown as IKnowledgeSearch;
    const service = new UnifiedSearchService(router as never);

    const run = (limit: number) =>
      runWithPrincipal(principal, () =>
        service.searchBucketed('needle', { base: 'default', limit })
      );

    expect((await run(Number.NaN)).docs).toHaveLength(1);
    expect((await run(-1)).docs).toHaveLength(1);
    expect((await run(1)).docs).toHaveLength(1);
    expect((await run(5)).docs).toHaveLength(1);
  });
});
