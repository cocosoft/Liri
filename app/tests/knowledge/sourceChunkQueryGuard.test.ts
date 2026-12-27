/**
 * Issue #1101：SourceChunkStore.search 非字符串/空白查询返回 [] 且不抛错。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';

let dir: string;
let store: SourceChunkStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-source-query-'));
  store = new SourceChunkStore(join(dir, 'source.db'));
  await store.replaceForRaw('raw.pdf', [
    { rawPath: 'raw.pdf', seq: 0, page: 1, text: 'needle alpha' },
    { rawPath: 'raw.pdf', seq: 1, page: 1, text: 'other beta' },
  ]);
});

afterEach(async () => {
  await store.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('SourceChunkStore.search 查询边界', () => {
  it('非字符串/空白返回 []，正常查询仍命中', async () => {
    expect(await store.search(123 as never)).toEqual([]);
    expect(await store.search('   ')).toEqual([]);
    const hits = await store.search('needle');
    expect(hits.map((h) => h.seq)).toEqual([0]);
  });
});
