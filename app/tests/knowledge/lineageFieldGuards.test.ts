/**
 * Issue #1519：LineageStore 字段/元素入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineageStore } from '@openliri/knowledge/lineage/LineageStore';

let dir: string;
let store: LineageStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-lineage-field-guards-'));
  store = new LineageStore(join(dir, 'lineage.db'));
  await store.addLinks(
    'doc.md',
    [{ artifactType: 'page', artifactId: 'p1' }],
    1
  );
});

afterEach(async () => {
  await store.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('LineageStore 字段/元素守卫', () => {
  it('非字符串过滤字段忽略；异常 artifacts 元素跳过；正常读写不回归', async () => {
    const all = await store.query({
      docPath: {} as never,
      domain: [] as never,
    });
    expect(all).toHaveLength(1);

    expect(
      await store.addLinks(
        'doc.md',
        [null, { artifactType: 1, artifactId: 'x' }] as never,
        1
      )
    ).toBe(0);
    expect(
      await store.addLinks(
        {} as never,
        [{ artifactType: 'page', artifactId: 'p2' }],
        1
      )
    ).toBe(0);

    expect(await store.query({ docPath: 'doc.md' })).toHaveLength(1);
    expect(
      await store.addLinks(
        'doc2.md',
        [{ artifactType: 'page', artifactId: 'p2' }],
        2
      )
    ).toBe(1);
  });
});
