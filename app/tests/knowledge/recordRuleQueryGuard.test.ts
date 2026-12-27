/**
 * Issue #1178：RecordStore/RuleStore.search 非字符串/空白查询返回 []。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordStore } from '@openliri/knowledge/record/RecordStore';
import { RuleStore } from '@openliri/knowledge/rule/RuleStore';

let dir: string;
let recordStore: RecordStore;
let ruleStore: RuleStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-record-rule-query-'));
  recordStore = new RecordStore(join(dir, 'record.db'));
  ruleStore = new RuleStore(join(dir, 'rule.db'));
  await recordStore.upsert({
    type: 'contract',
    key: 'needle-001',
    data: { note: 'needle data' },
    evidence: { note: 'needle evidence' },
    domain: 'knowledge',
    sourceFile: 'a.md',
  });
  await ruleStore.upsert({
    id: 'needle-rule',
    kind: 'guideline',
    statement: 'needle statement',
    triggers: ['needle'],
    constraintStrength: 'should',
    appliesTo: [],
    conflictOf: [],
    evidence: {},
    domain: 'knowledge',
    sourceFile: 'a.md',
  });
});

afterEach(async () => {
  await recordStore.close();
  await ruleStore.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('RecordStore/RuleStore.search 查询边界', () => {
  it('非字符串/空白返回 []，正常查询仍命中', async () => {
    expect(await recordStore.search(123 as never)).toEqual([]);
    expect(await recordStore.search('   ')).toEqual([]);
    expect((await recordStore.search('needle')).length).toBe(1);

    expect(await ruleStore.search(123 as never)).toEqual([]);
    expect(await ruleStore.search('   ')).toEqual([]);
    expect((await ruleStore.search('needle')).length).toBe(1);
  });
});
