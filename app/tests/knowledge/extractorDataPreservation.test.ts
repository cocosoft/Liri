/**
 * 规则/记录抽取数据保全回归（P0-02）
 *
 * 约束：模型未配置、LLM 解析失败、空结果时必须保留该来源文件的旧规则/旧记录；
 * 只有完整抽取成功后才替换旧行。
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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

const dir = mkdtempSync(join(tmpdir(), 'kb-extract-preserve-'));
const pagePath = join(dir, 'page.md');
const originalRuntime = getKnowledgeRuntime();
let quickModel: string | undefined = 'test-quick';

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

function newRuleStore(name: string): RuleStore {
  return new RuleStore(join(dir, name));
}

function newRecordStore(name: string): RecordStore {
  return new RecordStore(join(dir, name));
}

async function seedRule(store: RuleStore): Promise<void> {
  await store.upsert({
    id: 'old-rule',
    kind: 'guideline',
    statement: '旧规则',
    triggers: ['旧场景'],
    constraintStrength: 'should',
    appliesTo: [],
    conflictOf: [],
    evidence: { statement: '旧原文' },
    domain: 'knowledge',
    sourceFile: pagePath,
  });
}

async function seedRecord(store: RecordStore): Promise<void> {
  await store.upsert({
    type: 'contract',
    key: 'OLD-001',
    data: { contract_no: 'OLD-001', title: '旧合同' },
    evidence: { contract_no: '旧原文' },
    domain: 'knowledge',
    sourceFile: pagePath,
  });
}

describe('规则/记录抽取失败不丢旧数据', () => {
  beforeAll(() => {
    writeFileSync(pagePath, '# 页面正文\n条款内容', 'utf-8');
    registerKnowledgeRuntime({
      ...originalRuntime,
      resolveModel: () => quickModel,
    });
  });

  afterAll(() => {
    registerKnowledgeRuntime(originalRuntime);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows：SQLite 句柄释放滞后，交给系统临时目录清理
    }
  });

  it('规则：未配置 quick 模型时保留旧规则', async () => {
    quickModel = undefined;
    const store = newRuleStore('rules-no-model.db');
    await seedRule(store);

    const summary = await extractRulesFromCompiledPages(
      fakeAi('{"rules":[]}'),
      ruleSchemas,
      [pagePath],
      store
    );

    expect(summary.saved).toBe(0);
    expect((await store.listBySourceFile(pagePath)).map((r) => r.id)).toEqual([
      'old-rule',
    ]);
  });

  it('规则：LLM 输出非 JSON 时保留旧规则', async () => {
    quickModel = 'test-quick';
    const store = newRuleStore('rules-bad-json.db');
    await seedRule(store);

    const summary = await extractRulesFromCompiledPages(
      fakeAi('这不是 JSON'),
      ruleSchemas,
      [pagePath],
      store
    );

    expect(summary.saved).toBe(0);
    expect((await store.listBySourceFile(pagePath)).map((r) => r.id)).toEqual([
      'old-rule',
    ]);
  });

  it('规则：LLM 返回空规则数组时保留旧规则', async () => {
    quickModel = 'test-quick';
    const store = newRuleStore('rules-empty.db');
    await seedRule(store);

    const summary = await extractRulesFromCompiledPages(
      fakeAi('{"rules":[]}'),
      ruleSchemas,
      [pagePath],
      store
    );

    expect(summary.saved).toBe(0);
    expect((await store.listBySourceFile(pagePath)).map((r) => r.id)).toEqual([
      'old-rule',
    ]);
  });

  it('规则：抽取成功后才替换旧规则', async () => {
    quickModel = 'test-quick';
    const store = newRuleStore('rules-success.db');
    await seedRule(store);

    const summary = await extractRulesFromCompiledPages(
      fakeAi(
        JSON.stringify({
          rules: [
            {
              kind: 'guideline',
              statement: '新规则陈述',
              triggers: ['新场景'],
              constraintStrength: 'should',
              appliesTo: [],
              conflictOf: [],
              evidence: { statement: '新原文' },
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
    expect(rows).toHaveLength(1);
    expect(rows[0]!.statement).toBe('新规则陈述');
  });

  it('记录：未配置 quick 模型时保留旧记录', async () => {
    quickModel = undefined;
    const store = newRecordStore('records-no-model.db');
    await seedRecord(store);

    const summary = await extractRecordsFromCompiledPages(
      fakeAi('{"records":[]}'),
      recordSchemas,
      [pagePath],
      store
    );

    expect(summary.saved).toBe(0);
    expect((await store.listBySourceFile(pagePath)).map((r) => r.key)).toEqual([
      'OLD-001',
    ]);
  });

  it('记录：LLM 输出非 JSON 时保留旧记录', async () => {
    quickModel = 'test-quick';
    const store = newRecordStore('records-bad-json.db');
    await seedRecord(store);

    const summary = await extractRecordsFromCompiledPages(
      fakeAi('这不是 JSON'),
      recordSchemas,
      [pagePath],
      store
    );

    expect(summary.saved).toBe(0);
    expect((await store.listBySourceFile(pagePath)).map((r) => r.key)).toEqual([
      'OLD-001',
    ]);
  });

  it('记录：LLM 返回空记录数组时保留旧记录', async () => {
    quickModel = 'test-quick';
    const store = newRecordStore('records-empty.db');
    await seedRecord(store);

    const summary = await extractRecordsFromCompiledPages(
      fakeAi('{"records":[]}'),
      recordSchemas,
      [pagePath],
      store
    );

    expect(summary.saved).toBe(0);
    expect((await store.listBySourceFile(pagePath)).map((r) => r.key)).toEqual([
      'OLD-001',
    ]);
  });

  it('记录：抽取成功后才替换旧记录', async () => {
    quickModel = 'test-quick';
    const store = newRecordStore('records-success.db');
    await seedRecord(store);

    const summary = await extractRecordsFromCompiledPages(
      fakeAi(
        JSON.stringify({
          records: [
            {
              type: 'contract',
              fields: { contract_no: 'NEW-001', title: '新合同' },
              evidence: { contract_no: '新原文' },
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
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toBe('NEW-001');
  });

  it('规则：显式 domain 写入指定域', async () => {
    quickModel = 'test-quick';
    const store = newRuleStore('rules-domain.db');

    await extractRulesFromCompiledPages(
      fakeAi(
        JSON.stringify({
          rules: [
            {
              kind: 'guideline',
              statement: '域规则',
              triggers: [],
              constraintStrength: 'should',
              appliesTo: [],
              conflictOf: [],
              evidence: { statement: '域规则原文' },
            },
          ],
        })
      ),
      ruleSchemas,
      [pagePath],
      store,
      'finance'
    );

    const rows = await store.listBySourceFile(pagePath);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.domain).toBe('finance');
  });

  it('记录：显式 domain 写入指定域', async () => {
    quickModel = 'test-quick';
    const store = newRecordStore('records-domain.db');

    await extractRecordsFromCompiledPages(
      fakeAi(
        JSON.stringify({
          records: [
            {
              type: 'contract',
              fields: { contract_no: 'FIN-001', title: '域合同' },
              evidence: { contract_no: '域原文' },
            },
          ],
        })
      ),
      recordSchemas,
      [pagePath],
      store,
      'finance'
    );

    const rows = await store.listBySourceFile(pagePath);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.domain).toBe('finance');
  });
});
