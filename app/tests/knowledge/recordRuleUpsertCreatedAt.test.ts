/**
 * RuleStore/RecordStore 更新返回 createdAt 与持久化一致回归（issue #2485）。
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-upsert-createdat-'));
  recordStore = new RecordStore(join(dir, 'record.db'));
  ruleStore = new RuleStore(join(dir, 'rule.db'));
});

afterEach(async () => {
  await recordStore.close();
  await ruleStore.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('RuleStore/RecordStore upsert createdAt（issue #2485）', () => {
  it('更新同 id/key 返回首次 createdAt，updatedAt 刷新', async () => {
    const recInput = {
      type: 'contract',
      key: 'k1',
      data: { v: 1 },
      evidence: { v: '1' },
      domain: 'knowledge',
      sourceFile: 'a.md',
    };
    const r1 = await recordStore.upsert(recInput);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const r2 = await recordStore.upsert({
      ...recInput,
      data: { v: 2 },
    });
    expect(r2.createdAt).toBe(r1.createdAt);
    expect(r2.updatedAt).toBeGreaterThanOrEqual(r1.updatedAt);
    expect(r2.data).toEqual({ v: 2 });
    const storedRec = (await recordStore.listBySourceFile('a.md')).find(
      (r) => r.id === 'contract:k1'
    );
    expect(storedRec?.createdAt).toBe(r1.createdAt);

    const ruleInput = {
      id: 'rule-1',
      kind: 'guideline' as const,
      statement: 's1',
      triggers: ['t'],
      constraintStrength: 'should' as const,
      appliesTo: [],
      conflictOf: [],
      evidence: {},
      domain: 'knowledge',
      sourceFile: 'a.md',
    };
    const u1 = await ruleStore.upsert(ruleInput);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const u2 = await ruleStore.upsert({ ...ruleInput, statement: 's2' });
    expect(u2.createdAt).toBe(u1.createdAt);
    expect(u2.updatedAt).toBeGreaterThanOrEqual(u1.updatedAt);
    expect(u2.statement).toBe('s2');
    const storedRule = (await ruleStore.listBySourceFile('a.md')).find(
      (r) => r.id === 'rule-1'
    );
    expect(storedRule?.createdAt).toBe(u1.createdAt);
  });
});
