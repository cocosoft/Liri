/**
 * AutoRagService.searchPages 空白关键词过滤回归（issue #2279）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoRagService } from '@openliri/knowledge/AutoRagService';

let root: string;
let svc: AutoRagService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-autorag-blank-kw-'));
  writeFileSync(join(root, 'a.md'), 'hello world', 'utf-8');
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
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('AutoRagService 空白关键词（issue #2279）', () => {
  it('空白关键词返回空，正常关键词仍命中', async () => {
    expect(await svc.searchPages([' '], 3)).toEqual([]);
    expect(await svc.searchPages(['\t', '\n'], 3)).toEqual([]);
    expect(await svc.searchPages([' hello '], 3)).toHaveLength(1);
  });
});
