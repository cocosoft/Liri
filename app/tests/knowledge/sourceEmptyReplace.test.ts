/**
 * Issue #158：SourceChunkStore.replaceForRaw(raw, []) 应清理旧原文块。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';

const dir = mkdtempSync(join(tmpdir(), 'kb-source-empty-'));

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('SourceChunkStore.replaceForRaw 空分块', () => {
  it('替换为空数组时清理该 raw 的旧块且不影响其他 raw', async () => {
    const store = new SourceChunkStore(join(dir, 'source.db'));
    try {
      await store.replaceForRaw('a.pdf', [
        { rawPath: 'a.pdf', seq: 0, page: 1, text: 'old needle a' },
      ]);
      await store.replaceForRaw('b.pdf', [
        { rawPath: 'b.pdf', seq: 0, page: 1, text: 'old needle b' },
      ]);

      expect(await store.replaceForRaw('a.pdf', [])).toBe(0);

      const hits = await store.search('old needle');
      expect(hits.map((c) => c.rawPath)).toEqual(['b.pdf']);
    } finally {
      await store.close();
    }
  });
});
