/**
 * Issue #1582：FAQService.search 过滤字段类型守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-search-filter-'));
  svc = new FAQService(join(dir, 'faq.db'));
  await svc.create({
    knowledgeBaseName: 'kb',
    question: 'Q',
    answer: 'A',
    category: 'cat',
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

describe('FAQ 搜索过滤守卫', () => {
  it('非字符串过滤字段忽略；正常过滤不回归', async () => {
    expect(
      await svc.search({
        query: 'Q',
        knowledgeBaseName: {} as never,
      } as never)
    ).toHaveLength(1);
    expect(
      await svc.search({
        query: 'Q',
        category: [] as never,
      } as never)
    ).toHaveLength(1);
    expect(
      await svc.search({
        query: 'Q',
        knowledgeBaseName: 'kb',
        category: 'cat',
      })
    ).toHaveLength(1);
    expect(
      await svc.search({
        query: 'Q',
        knowledgeBaseName: 'other',
      })
    ).toHaveLength(0);
  });
});
