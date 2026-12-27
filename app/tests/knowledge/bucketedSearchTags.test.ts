/**
 * Issue #799：分桶搜索 buckets 应应用 tags 过滤。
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
  home = mkdtempSync(join(tmpdir(), 'kb-bucket-tags-'));
  dataDir = mkdtempSync(join(tmpdir(), 'kb-bucket-tags-data-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
  resetFAQServiceScopedForTest();
  const faq = getFAQService();
  await faq.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha t1',
    answer: 'a',
    tags: ['t1'],
  });
  await faq.create({
    knowledgeBaseName: 'kb1',
    question: 'alpha t2',
    answer: 'b',
    tags: ['t2'],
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

describe('分桶搜索 tags 过滤', () => {
  it('docs 调用带 tags，faqs 仅返回 tags 命中条目；无 tags 返回全部', async () => {
    const routerCalls: Array<{ tags?: string[] }> = [];
    const router = {
      search: async (_q: string, opts: { tags?: string[] }) => {
        routerCalls.push(opts);
        return [];
      },
    };
    const svc = new UnifiedSearchService(router as never);

    const filtered = await svc.searchBucketed('alpha', {
      limit: 5,
      tags: ['T1'],
    });
    expect(routerCalls[0]?.tags).toEqual(['T1']);
    expect(filtered.faqs.map((f) => f.question)).toEqual(['alpha t1']);

    const all = await svc.searchBucketed('alpha', { limit: 5 });
    expect(all.faqs).toHaveLength(2);
  });
});
