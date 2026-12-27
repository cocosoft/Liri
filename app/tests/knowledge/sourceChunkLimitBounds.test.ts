/**
 * Issue #692：SourceChunkStore.search limit 边界收敛。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';

let home: string;
let store: SourceChunkStore | null = null;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'kb-source-limit-'));
});

afterEach(async () => {
  await store?.close();
  store = null;
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('SourceChunkStore limit 收敛', () => {
  it('负数 limit 不返回全部，NaN 回退默认，正常 limit 生效', async () => {
    store = new SourceChunkStore(join(home, 'sc.db'));
    await store.replaceForRaw('/kb/a.pdf', [
      { rawPath: '/kb/a.pdf', seq: 1, text: 'alpha one' },
      { rawPath: '/kb/a.pdf', seq: 2, text: 'alpha two' },
      { rawPath: '/kb/a.pdf', seq: 3, text: 'alpha three' },
    ]);

    expect((await store.search('alpha', { limit: -1 })).length).toBe(1);
    expect((await store.search('alpha', { limit: Number.NaN })).length).toBe(3);
    expect((await store.search('alpha', { limit: 2 })).length).toBe(2);
  });
});
