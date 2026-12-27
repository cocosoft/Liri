/**
 * Issue #1614：RecordStore.search 过滤字段类型守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordStore } from '@openliri/knowledge/record/RecordStore';

let dir: string;
let store: RecordStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-record-search-filter-'));
  store = new RecordStore(join(dir, 'record.db'));
  await store.upsert({
    type: 'contract',
    key: 'needle-001',
    data: { note: 'needle data' },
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

describe('RecordStore 搜索过滤守卫', () => {
  it('非字符串过滤字段忽略；正常过滤不回归', async () => {
    expect(await store.search('needle')).toHaveLength(1);
    expect(
      await store.search('needle', {
        type: {} as never,
        domain: [] as never,
      } as never)
    ).toHaveLength(1);
    expect(
      await store.search('needle', { type: 'contract', domain: 'kb' })
    ).toHaveLength(1);
    expect(await store.search('needle', { type: 'other' })).toHaveLength(0);
  });
});
