/**
 * Issue #798：FAQ list/search 参数边界收敛，避免 NaN SQL 与负数绕过。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getFAQService,
  resetFAQServiceScopedForTest,
} from '@openliri/knowledge/faq/FAQService';

let dataDir: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
  previousDataDir = process.env.LIRI_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'kb-faq-bounds-'));
  process.env.LIRI_DATA_DIR = dataDir;
  resetFAQServiceScopedForTest();
  const svc = getFAQService();
  await svc.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha one',
    answer: 'answer one',
  });
  await svc.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha two',
    answer: 'answer two',
  });
});

afterEach(async () => {
  await getFAQService().close();
  resetFAQServiceScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows 临时句柄释放滞后时交给系统临时目录
  }
});

describe('FAQ 分页/搜索参数边界', () => {
  it('NaN/负数收敛，非法 query 安全返回空', async () => {
    const svc = getFAQService();

    const nanList = await svc.list({
      knowledgeBaseName: 'kb1',
      limit: Number.NaN,
      offset: Number.NaN,
    });
    expect(nanList).toHaveLength(2);

    const negativeList = await svc.list({
      knowledgeBaseName: 'kb1',
      limit: -1,
      offset: 0,
    });
    expect(negativeList).toHaveLength(1);

    const nanSearch = await svc.search({
      query: 'alpha',
      topK: Number.NaN,
    });
    expect(nanSearch).toHaveLength(2);

    const topOne = await svc.search({ query: 'alpha', topK: 1 });
    expect(topOne).toHaveLength(1);

    expect(await svc.search({ query: 123 as never })).toEqual([]);
  });
});
