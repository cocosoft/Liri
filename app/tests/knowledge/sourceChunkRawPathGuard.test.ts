/**
 * Issue #1515：SourceChunkStore rawPath 入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceChunkStore } from '@openliri/knowledge/source/SourceChunkStore';

let dir: string;
let store: SourceChunkStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-source-rawpath-guard-'));
  store = new SourceChunkStore(join(dir, 'source.db'));
  await store.replaceForRaw('raw.pdf', [
    { rawPath: 'raw.pdf', seq: 0, text: 'needle' },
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

describe('SourceChunkStore rawPath 守卫', () => {
  it('非字符串 rawPath 安全无操作；正常 deleteByRaw 不回归', async () => {
    expect(await store.deleteByRaw({} as never)).toBe(0);
    expect(
      await store.replaceForRaw({} as never, [
        { rawPath: 'x', seq: 0, text: 'x' },
      ])
    ).toBe(0);
    expect(await store.search('needle')).toHaveLength(1);

    expect(await store.deleteByRaw('raw.pdf')).toBe(1);
    expect(await store.search('needle')).toEqual([]);
  });
});
