/**
 * Issue #823：分桶搜索 tags 过滤需扩大候选 limit，避免漏召回。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  getFAQService,
  resetFAQServiceScopedForTest,
} from '@openliri/knowledge/faq/FAQService';
import { UnifiedSearchService } from '@openliri/knowledge/search/UnifiedSearchService';

let home: string;
let dataDir: string;
let previousOverride: string | null;
let previousDataDir: string | undefined;

beforeEach(async () => {
  previousOverride = getUserDataDirOverride();
  previousDataDir = process.env.LIRI_DATA_DIR;
  home = mkdtempSync(join(tmpdir(), 'kb-bucket-tag-limit-'));
  dataDir = mkdtempSync(join(tmpdir(), 'kb-bucket-tag-limit-data-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
  resetFAQServiceScopedForTest();
  const faq = getFAQService();
  await faq.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha old t1',
    answer: 'a',
    tags: ['t1'],
  });
  await new Promise((r) => setTimeout(r, 5));
  await faq.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha new t2a',
    answer: 'b',
    tags: ['t2'],
  });
  await new Promise((r) => setTimeout(r, 5));
  await faq.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha new t2b',
    answer: 'c',
    tags: ['t2'],
    recommended: true,
  });
});

afterEach(async () => {
  await getFAQService().close();
  resetFAQServiceScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, dataDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('分桶搜索 tags 候选 limit 扩展', () => {
  it('tags 过滤后仍召回较早命中项；无 tags 保持最新 limit', async () => {
    const svc = new UnifiedSearchService({
      search: async () => [],
    } as never);

    const filtered = await svc.searchBucketed('alpha', {
      limit: 5,
      faqLimit: 1,
      tags: ['t1'],
    });
    expect(filtered.faqs.map((f) => f.question)).toEqual(['alpha old t1']);

    const latest = await svc.searchBucketed('alpha', {
      limit: 5,
      faqLimit: 1,
    });
    expect(latest.faqs.map((f) => f.question)).toEqual(['alpha new t2b']);
  });
});
