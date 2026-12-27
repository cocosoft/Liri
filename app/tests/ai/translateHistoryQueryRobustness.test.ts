/**
 * 翻译历史查询 LIKE 转义与分页归一化回归（Issue #1508）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';

let tempDir: string | null = null;
let store: TranslateHistoryStore | null = null;

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'liri-translate-query-'));
  store = TranslateHistoryStore.getInstance(join(tempDir, 'app.db'));
  await store.initialize();
  for (const text of ['100% done', 'a_b', 'plain']) {
    await store.insert({
      groupId: `g-${text}`,
      sourceText: text,
      translatedText: `${text}-translated`,
      sourceLang: 'zh',
      targetLang: 'en',
      model: 'test-model',
      durationMs: 1,
      usageJson: null,
    });
  }
});

afterEach(() => {
  store?.close();
  store = null;
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Windows 句柄释放滞后交给系统临时目录清理
    }
    tempDir = null;
  }
});

describe('TranslateHistoryStore.query 健壮性', () => {
  it('搜索 % / _ 按字面匹配而不是 SQL 通配符', async () => {
    const percent = await store!.query({ search: '%' });
    expect(percent.records.map((r) => r.sourceText)).toEqual(['100% done']);

    const underscore = await store!.query({ search: '_' });
    expect(underscore.records.map((r) => r.sourceText)).toEqual(['a_b']);
  });

  it('负数/非法分页参数归一化为默认 page=1,pageSize=20', async () => {
    const page = await store!.query({ page: -1, pageSize: -5 });
    expect(page.page).toBe(1);
    expect(page.pageSize).toBe(20);
    expect(page.total).toBe(3);
    expect(page.records).toHaveLength(3);
  });
});
