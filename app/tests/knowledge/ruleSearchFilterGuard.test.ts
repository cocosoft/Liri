/**
 * Issue #1613：RuleStore.search 过滤字段类型守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuleStore } from '@openliri/knowledge/rule/RuleStore';

let dir: string;
let store: RuleStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-rule-search-filter-'));
  store = new RuleStore(join(dir, 'rule.db'));
  await store.upsert({
    id: 'r1',
    kind: 'guideline',
    statement: 'needle statement',
    triggers: ['needle'],
    constraintStrength: 'should',
    appliesTo: [],
    conflictOf: [],
    evidence: {},
    domain: 'kb',
    sourceFile: 'page.md',
  });
});

afterEach(async () => {
  await store.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('RuleStore 搜索过滤守卫', () => {
  it('非字符串过滤字段忽略；正常过滤不回归', async () => {
    expect(await store.search('needle')).toHaveLength(1);
    expect(
      await store.search('needle', {
        kind: {} as never,
        strength: [] as never,
        domain: {} as never,
      } as never)
    ).toHaveLength(1);
    expect(
      await store.search('needle', { kind: 'guideline', domain: 'kb' })
    ).toHaveLength(1);
    expect(
      await store.search('needle', { kind: 'other' as never })
    ).toHaveLength(0);
  });
});
