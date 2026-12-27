/**
 * Issue #1240：RecordStore/RuleStore.search limit 边界收敛。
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
  dir = mkdtempSync(join(tmpdir(), 'kb-record-rule-limit-'));
  recordStore = new RecordStore(join(dir, 'record.db'));
  ruleStore = new RuleStore(join(dir, 'rule.db'));
  for (let i = 0; i < 3; i++) {
    await recordStore.upsert({
      type: 'contract',
      key: `needle-${i}`,
      data: { note: `needle data ${i}` },
      evidence: {},
      domain: 'knowledge',
      sourceFile: 'a.md',
    });
    await ruleStore.upsert({
      id: `needle-rule-${i}`,
      kind: 'guideline',
      statement: `needle statement ${i}`,
      triggers: ['needle'],
      constraintStrength: 'should',
      appliesTo: [],
      conflictOf: [],
      evidence: {},
      domain: 'knowledge',
      sourceFile: 'a.md',
    });
  }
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

describe('RecordStore/RuleStore.search limit 边界', () => {
  it('负/NaN limit 收敛，正常 limit 生效', async () => {
    for (const store of [recordStore, ruleStore]) {
      expect((await store.search('needle', { limit: -1 })).length).toBe(1);
      expect((await store.search('needle', { limit: 0 })).length).toBe(1);
      expect((await store.search('needle', { limit: 2 })).length).toBe(2);
      expect((await store.search('needle', { limit: Number.NaN })).length).toBe(
        3
      );
      expect((await store.search('needle')).length).toBe(3);
    }
  });
});
