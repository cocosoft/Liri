/**
 * Issue #1222：FAQService.list/search 非对象 params 返回 [] 不抛错。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-list-search-guard-'));
  svc = new FAQService(join(dir, 'faq.db'));
  await svc.create({
    knowledgeBaseName: 'kb',
    question: 'alpha question',
    answer: 'alpha answer',
  });
});

afterEach(async () => {
  await svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('FAQ list/search 入参守卫', () => {
  it('非对象 params 返回 []；正常查询仍命中', async () => {
    expect(await svc.list(null as never)).toEqual([]);
    expect(await svc.list(undefined as never)).toEqual([]);
    expect(await svc.list(123 as never)).toEqual([]);
    expect(await svc.search(null as never)).toEqual([]);
    expect(await svc.search(undefined as never)).toEqual([]);
    expect(await svc.search(123 as never)).toEqual([]);

    expect(await svc.list({ knowledgeBaseName: 'kb' })).toHaveLength(1);
    expect(await svc.search({ query: 'alpha' })).toHaveLength(1);
  });
});
