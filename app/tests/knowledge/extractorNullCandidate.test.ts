/**
 * RuleExtractor / RecordExtractor 跳过 null/非对象候选回归
 * （issue #2278 / #2256）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getKnowledgeRuntime,
  registerKnowledgeRuntime,
} from '@openliri/knowledge/runtime';
import { extractRulesFromCompiledPages } from '@openliri/knowledge/rule/RuleExtractor';
import { RuleStore } from '@openliri/knowledge/rule/RuleStore';
import { extractRecordsFromCompiledPages } from '@openliri/knowledge/record/RecordExtractor';
import { RecordStore } from '@openliri/knowledge/record/RecordStore';
import type {
  RuleSchema,
  RecordSchema,
} from '@openliri/knowledge/schema/SchemaLoader';

const dir = mkdtempSync(join(tmpdir(), 'kb-extract-null-candidate-'));
const pagePath = join(dir, 'page.md');
const originalRuntime = getKnowledgeRuntime();

const ruleSchemas = new Map<string, RuleSchema>([
  [
    'guideline',
    {
      kind: 'guideline',
      displayName: '指南',
      description: '指南规则',
      strengths: ['mandatory', 'should', 'may'],
    },
  ],
]);
const recordSchemas = new Map<string, RecordSchema>([
  [
    'contract',
    {
      type: 'contract',
      displayName: '合同',
      description: '合同记录',
      primaryKey: 'contract_no',
      fields: {
        contract_no: { type: 'string', required: true, description: '编号' },
        title: { type: 'string', description: '标题' },
      },
    },
  ],
]);

function fakeAi(content: string) {
  return {
    generate: async () => ({ content }),
  } as unknown as Parameters<typeof extractRulesFromCompiledPages>[0];
}

beforeAll(() => {
  writeFileSync(pagePath, '# 页面\n条款内容', 'utf-8');
  registerKnowledgeRuntime({
    ...originalRuntime,
    resolveModel: () => 'test-quick',
  });
});

afterAll(() => {
  registerKnowledgeRuntime(originalRuntime);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('Extractor null 候选容错（issue #2278 / #2256）', () => {
  it('规则候选 null 不拖垮整页合法规则', async () => {
    const store = new RuleStore(join(dir, 'rule-null.db'));
    try {
      const summary = await extractRulesFromCompiledPages(
        fakeAi(
          JSON.stringify({
            rules: [
              null,
              'bad',
              {
                kind: 'guideline',
                statement: '新规则陈述',
                triggers: ['场景'],
                constraintStrength: 'should',
                appliesTo: [],
                conflictOf: [],
                evidence: { statement: '新规则陈述' },
              },
            ],
          })
        ),
        ruleSchemas,
        [pagePath],
        store
      );
      expect(summary.saved).toBe(1);
      const rows = await store.listBySourceFile(pagePath);
      expect(rows.map((r) => r.statement)).toEqual(['新规则陈述']);
    } finally {
      await store.close();
    }
  });

  it('记录候选 null 不拖垮整页合法记录', async () => {
    const store = new RecordStore(join(dir, 'record-null.db'));
    try {
      const summary = await extractRecordsFromCompiledPages(
        fakeAi(
          JSON.stringify({
            records: [
              null,
              42,
              {
                type: 'contract',
                fields: { contract_no: 'C1', title: '合同一' },
                evidence: { contract_no: 'C1' },
              },
            ],
          })
        ),
        recordSchemas,
        [pagePath],
        store
      );
      expect(summary.saved).toBe(1);
      const rows = await store.listBySourceFile(pagePath);
      expect(rows.map((r) => r.key)).toEqual(['C1']);
    } finally {
      await store.close();
    }
  });
});
