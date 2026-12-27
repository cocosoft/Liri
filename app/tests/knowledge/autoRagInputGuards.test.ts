/**
 * Issue #1500：AutoRagService 非数组 keywords/非字符串 query 守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoRagService } from '@openliri/knowledge/AutoRagService';

let root: string;
let svc: AutoRagService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-autorag-input-guards-'));
  writeFileSync(join(root, 'a.md'), 'alpha content', 'utf-8');
  const fakeEmbedding = {
    initialize: async () => undefined,
    embedOne: async () => [1, 0],
  };
  svc = new AutoRagService(root, fakeEmbedding as never);
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('AutoRagService 入参守卫', () => {
  it('非数组 keywords/非字符串 query 返回空；正常检索不回归', async () => {
    expect(await svc.searchPages(null as never)).toEqual([]);
    expect(await svc.searchPages('alpha' as never)).toEqual([]);
    expect(await svc.retrieve(null as never)).toEqual([]);
    expect(await svc.semanticSearch(123 as never)).toEqual([]);

    expect(await svc.searchPages(['alpha'], 2)).toHaveLength(1);
    expect(await svc.semanticSearch('q', 2)).toHaveLength(1);
    expect(await svc.retrieve('alpha')).toHaveLength(1);
  });
});
