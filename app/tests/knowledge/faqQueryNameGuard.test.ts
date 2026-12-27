/**
 * Issue #1512：FAQService list/count/getCategories knowledgeBaseName 守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-query-name-'));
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

describe('FAQ 查询 knowledgeBaseName 守卫', () => {
  it('非字符串名称安全返回；category 非法过滤忽略；正常查询不回归', async () => {
    expect(await svc.list({ knowledgeBaseName: {} as never } as never)).toEqual(
      []
    );
    expect(
      await svc.list({
        knowledgeBaseName: 'kb',
        category: {} as never,
      } as never)
    ).toHaveLength(1);
    expect(await svc.count({} as never)).toBe(0);
    expect(await svc.getCategories({} as never)).toEqual([]);

    expect(await svc.list({ knowledgeBaseName: 'kb' })).toHaveLength(1);
    expect(await svc.count('kb')).toBe(1);
    expect(await svc.getCategories('kb')).toEqual(['cat']);
  });
});
