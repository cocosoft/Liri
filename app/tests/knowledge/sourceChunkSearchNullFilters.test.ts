/**
 * SourceChunkStore.search filters=null 入参守卫回归（issue #2183）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';

const dirs: string[] = [];
const stores: SourceChunkStore[] = [];
afterEach(async () => {
  while (stores.length) await stores.pop()!.close();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('SourceChunkStore.search 入参守卫（issue #2183）', () => {
  it('filters=null 不抛 TypeError，按默认过滤返回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'source-chunk-null-'));
    dirs.push(dir);
    const store = new SourceChunkStore(join(dir, 'chunks.db'));
    stores.push(store);
    await store.replaceForRaw('doc.txt', [
      { rawPath: 'doc.txt', seq: 0, text: 'needle in text' },
    ]);
    await expect(store.search('needle', null as never)).resolves.toHaveLength(
      1
    );
  });

  it('replaceForRaw 插入失败回滚，保留旧块（issue #2182）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'source-chunk-tx-'));
    dirs.push(dir);
    const store = new SourceChunkStore(join(dir, 'chunks.db'));
    stores.push(store);
    await store.replaceForRaw('doc.txt', [
      { rawPath: 'doc.txt', seq: 0, text: 'old chunk' },
    ]);
    await expect(
      store.replaceForRaw('doc.txt', [
        { rawPath: 'doc.txt', seq: 0, text: 'new ok' },
        { rawPath: 'doc.txt', seq: 0, text: 'duplicate seq' },
      ])
    ).rejects.toThrow();
    expect((await store.search('old', undefined)).length).toBeGreaterThan(0);
    expect(await store.search('new ok', undefined)).toHaveLength(0);
  });
});
