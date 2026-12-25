/**
 * knowledge_search record/rule 模式分页与阈值回归（P2-12）
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const dataDir = mkdtempSync(join(tmpdir(), 'kb-search-mode-'));
const tool = new KnowledgeSearchTool({ search: async () => [] } as never);

beforeAll(async () => {
  process.env.LIRI_DATA_DIR = dataDir;
  const recordStore = getRecordStore();
  for (let i = 1; i <= 3; i++) {
    await recordStore.upsert({
      type: 'contract',
      key: `kb-page-${i}`,
      data: { no: `kb-page-${i}` },
      evidence: {},
      domain: 'knowledge',
      sourceFile: `p${i}.md`,
    });
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const ruleStore = getRuleStore();
  for (let i = 1; i <= 3; i++) {
    await ruleStore.upsert({
      id: `kb-rule-${i}`,
      kind: 'tip',
      statement: `kb-rule statement ${i}`,
      constraintStrength: 'should',
      domain: 'knowledge',
      sourceFile: `r${i}.md`,
    });
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
});

afterAll(() => {
  resetRecordStoreScopedForTest();
  resetRuleStoreScopedForTest();
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后时交给系统临时目录
  }
});

describe('knowledge_search record/rule 模式分页与阈值', () => {
  it('record 模式应用 offset/limit/minScore', async () => {
    const full = await tool.execute(
      { query: 'kb-page', recordType: 'contract', limit: 10 },
      {} as never
    );
    expect(full.data as KnowledgeRoute[]).toHaveLength(3);

    const paged = await tool.execute(
      { query: 'kb-page', recordType: 'contract', limit: 1, offset: 1 },
      {} as never
    );
    expect((paged.data as KnowledgeRoute[]).map((r) => r.title)).toEqual([
      (full.data as KnowledgeRoute[])[1]!.title,
    ]);

    const filtered = await tool.execute(
      { query: 'kb-page', recordType: 'contract', limit: 10, minScore: 2 },
      {} as never
    );
    expect(filtered.data as KnowledgeRoute[]).toEqual([]);
  });

  it('rule 模式应用 offset/limit/minScore', async () => {
    const full = await tool.execute(
      { query: 'kb-rule', ruleKind: 'tip', limit: 10 },
      {} as never
    );
    expect(full.data as KnowledgeRoute[]).toHaveLength(3);

    const paged = await tool.execute(
      { query: 'kb-rule', ruleKind: 'tip', limit: 1, offset: 1 },
      {} as never
    );
    expect((paged.data as KnowledgeRoute[]).map((r) => r.title)).toEqual([
      (full.data as KnowledgeRoute[])[1]!.title,
    ]);

    const filtered = await tool.execute(
      { query: 'kb-rule', ruleKind: 'tip', limit: 10, minScore: 2 },
      {} as never
    );
    expect(filtered.data as KnowledgeRoute[]).toEqual([]);
  });
});
