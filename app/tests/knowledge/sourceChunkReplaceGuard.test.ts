/**
 * Issue #1264：SourceChunkStore.replaceForRaw 非数组 chunks 安全处理。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';

let dir: string;
let store: SourceChunkStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-source-replace-guard-'));
  store = new SourceChunkStore(join(dir, 'source.db'));
});

afterEach(async () => {
  await store.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('SourceChunkStore.replaceForRaw 入参守卫', () => {
  it('非数组 chunks 视为空并清空旧块，不抛错', async () => {
    await store.replaceForRaw('raw.pdf', [
      { rawPath: 'raw.pdf', seq: 0, text: 'needle alpha' },
    ]);
    expect(await store.replaceForRaw('raw.pdf', null as never)).toBe(0);
    expect(await store.search('needle')).toEqual([]);

    await store.replaceForRaw('raw.pdf', [
      { rawPath: 'raw.pdf', seq: 0, text: 'needle beta' },
    ]);
    expect(await store.replaceForRaw('raw.pdf', {} as never)).toBe(0);
    expect(await store.search('needle')).toEqual([]);

    await store.replaceForRaw('raw.pdf', [
      { rawPath: 'raw.pdf', seq: 0, text: 'needle gamma' },
    ]);
    expect((await store.search('needle')).length).toBe(1);
  });
});
