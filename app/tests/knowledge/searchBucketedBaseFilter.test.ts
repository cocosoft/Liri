/**
 * Issue #140：searchBucketed 的 docs/rules/records 桶必须遵守 base 过滤且不被前置截断丢命中。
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
import {
  getRuleStore,
  resetRuleStoreScopedForTest,
} from '@openliri/knowledge/rule/RuleStore';
import {
  getRecordStore,
  resetRecordStoreScopedForTest,
} from '@openliri/knowledge/record/RecordStore';
import { resetSourceChunkStoreScopedForTest } from '@openliri/knowledge/source/SourceChunkStore';
import type { IKnowledgeSearch } from '@openliri/docs/knowledge-types';

const dataDir = mkdtempSync(join(tmpdir(), 'kb-bucket-base-data-'));
const previousDataDir = process.env.LIRI_DATA_DIR;
let home: string;
let previousOverride: string | null;

function makePrincipal(): Principal {
  return {
    tenantId: `base-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    userId: 'alice',
    roles: ['user'],
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-bucket-base-home-'));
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

describe('UnifiedSearchService.searchBucketed base 过滤', () => {
  it('docs 桶按 base 过滤且不被前置 limit 截断', async () => {
    const principal = makePrincipal();
    const routes = Array.from({ length: 25 }, (_, i) => {
      const inDefault = i >= 20;
      return {
        title: `Doc ${i}`,
        snippet: `snippet ${i}`,
        category: '测试',
        score: 0.9,
        matchType: 'keyword',
        docPath: inDefault ? `default/doc-${i}.md` : `other/doc-${i}.md`,
        isKnowledgeDoc: true,
      };
    });
    const router = {
      search: async (_q: string, opts?: { maxResults?: number }) =>
        routes.slice(0, opts?.maxResults ?? 10),
    } as unknown as IKnowledgeSearch;
    const service = new UnifiedSearchService(router as never);

    const result = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', { base: 'default', limit: 5 })
    );

    expect(result.docs).toHaveLength(5);
    expect(result.docs.every((d) => d.docPath?.startsWith('default/'))).toBe(
      true
    );
  });

  it('rules 桶先扩大候选再按 base 过滤，不被 ruleLimit 截丢', async () => {
    const principal = makePrincipal();
    await runWithPrincipal(principal, async () => {
      const store = getRuleStore();
      await store.upsert({
        id: 'rule-default',
        kind: 'guideline',
        statement: 'needle default rule',
        triggers: [],
        constraintStrength: 'should',
        appliesTo: [],
        conflictOf: [],
        evidence: {},
        domain: 'knowledge',
        sourceFile: 'default/raw/r.md',
      });
      for (let i = 0; i < 5; i += 1) {
        await sleep(3);
        await store.upsert({
          id: `rule-other-${i}`,
          kind: 'guideline',
          statement: `needle other rule ${i}`,
          triggers: [],
          constraintStrength: 'should',
          appliesTo: [],
          conflictOf: [],
          evidence: {},
          domain: 'knowledge',
          sourceFile: `other/raw/r-${i}.md`,
        });
      }
    });

    const service = new UnifiedSearchService({
      search: async () => [],
    } as unknown as never);
    const result = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', { base: 'default', ruleLimit: 1 })
    );

    expect(result.rules).toHaveLength(1);
    expect(result.rules[0]?.ruleId).toBe('rule-default');
  });

  it('records 桶先扩大候选再按 base 过滤，不被 recordLimit 截丢', async () => {
    const principal = makePrincipal();
    await runWithPrincipal(principal, async () => {
      const store = getRecordStore();
      await store.upsert({
        type: 'contract',
        key: 'DEF-1',
        data: { note: 'needle default record' },
        evidence: {},
        domain: 'knowledge',
        sourceFile: 'default/raw/rec.md',
      });
      for (let i = 0; i < 5; i += 1) {
        await sleep(3);
        await store.upsert({
          type: 'contract',
          key: `OTHER-${i}`,
          data: { note: `needle other record ${i}` },
          evidence: {},
          domain: 'knowledge',
          sourceFile: `other/raw/rec-${i}.md`,
        });
      }
    });

    const service = new UnifiedSearchService({
      search: async () => [],
    } as never);
    const result = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', { base: 'default', recordLimit: 1 })
    );

    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.key).toBe('DEF-1');
  });
});
