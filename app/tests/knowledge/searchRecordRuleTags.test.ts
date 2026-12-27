/**
 * Issue #766：knowledge_search record/rule 模式应应用 tags 过滤。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { getDefaultDigestService } from '@openliri/knowledge/KnowledgeDigestService';
import { KnowledgeSearchTool } from '@openliri/knowledge/tools/KnowledgeSearchTool';
import type { KnowledgeRoute } from '@openliri/docs/knowledge-types';
import {
  getRecordStore,
  resetRecordStoreScopedForTest,
} from '@openliri/knowledge/record/RecordStore';
import {
  getRuleStore,
  resetRuleStoreScopedForTest,
} from '@openliri/knowledge/rule/RuleStore';

let home: string;
let dataDir: string;
let previousOverride: string | null;
let previousDataDir: string | undefined;

beforeEach(async () => {
  previousOverride = getUserDataDirOverride();
  previousDataDir = process.env.LIRI_DATA_DIR;
  home = mkdtempSync(join(tmpdir(), 'kb-record-tags-'));
  dataDir = mkdtempSync(join(tmpdir(), 'kb-record-tags-data-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;

  const recordStore = getRecordStore();
  for (const name of ['a', 'b']) {
    await recordStore.upsert({
      type: 'contract',
      key: `kb-tag-${name}`,
      data: { no: `kb-tag-${name}` },
      evidence: {},
      domain: 'knowledge',
      sourceFile: `default/${name}.md`,
    });
  }
  const ruleStore = getRuleStore();
  for (const name of ['a', 'b']) {
    await ruleStore.upsert({
      id: `kb-tag-rule-${name}`,
      kind: 'tip',
      statement: `kb-tag rule ${name}`,
      constraintStrength: 'should',
      domain: 'knowledge',
      sourceFile: `default/${name}.md`,
    });
  }
});

afterEach(() => {
  resetRecordStoreScopedForTest();
  resetRuleStoreScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, dataDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('record/rule 模式 tags 过滤', () => {
  it('带 tags 只返回命中标签文档的记录/规则，不带 tags 返回全部', async () => {
    const spy = spyOn(
      getDefaultDigestService(),
      'getAllDigests'
    ).mockResolvedValue([
      { path: 'default/a.md', tags: ['t1'] },
      { path: 'default/b.md', tags: ['t2'] },
    ] as never);
    try {
      const tool = new KnowledgeSearchTool({
        search: async () => [],
      } as never);
      const ctx = {} as never;

      const recTagged = await tool.execute(
        { query: 'kb-tag', recordType: 'contract', tags: ['T1'], limit: 10 },
        ctx
      );
      expect(
        (recTagged.data as KnowledgeRoute[]).map((r) => r.docPath).sort()
      ).toEqual(['default/a.md']);

      const recAll = await tool.execute(
        { query: 'kb-tag', recordType: 'contract', limit: 10 },
        ctx
      );
      expect(recAll.data as KnowledgeRoute[]).toHaveLength(2);

      const ruleTagged = await tool.execute(
        { query: 'kb-tag', ruleKind: 'tip', tags: 't1', limit: 10 },
        ctx
      );
      expect(
        (ruleTagged.data as KnowledgeRoute[]).map((r) => r.docPath).sort()
      ).toEqual(['default/a.md']);

      const ruleAll = await tool.execute(
        { query: 'kb-tag', ruleKind: 'tip', limit: 10 },
        ctx
      );
      expect(ruleAll.data as KnowledgeRoute[]).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
});
