/**
 * Issue #1248：LineageStore.query/addLinks 非对象/非数组入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineageStore } from '@openliri/knowledge/lineage/LineageStore';

let dir: string;
let store: LineageStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-lineage-input-'));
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

describe('LineageStore 入参守卫', () => {
  it('query 非对象 filters 视为空；addLinks 非数组返回 0', async () => {
    expect(await store.query(null as never)).toHaveLength(1);
    expect(await store.query(undefined as never)).toHaveLength(1);
    expect(await store.addLinks('doc.md', null as never, 1)).toBe(0);
    expect(await store.query({ docPath: 'doc.md' })).toHaveLength(1);
    expect(await store.query({ version: 1 })).toHaveLength(1);
  });
});
