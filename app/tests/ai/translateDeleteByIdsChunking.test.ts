/**
 * TranslateHistoryStore.deleteByIds 大批量分块删除回归（issue #2544）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';

let tempDir: string;
let store: TranslateHistoryStore;

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'liri-translate-delete-chunk-'));
  store = TranslateHistoryStore.getInstance(join(tempDir, 'app.db'));
  await store.initialize();
});

afterEach(() => {
  store.close();
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统临时目录清理
  }
});

describe('TranslateHistoryStore.deleteByIds 分块（issue #2544）', () => {
  it('大量 ID 分块执行删除且累计真实删除条数', async () => {
    const record = (text: string) => ({
      groupId: `g-${text}`,
      sourceText: text,
      translatedText: `${text}-translated`,
      sourceLang: 'zh',
      targetLang: 'en',
      model: 'test-model',
      durationMs: 1,
      usageJson: null,
    });
    const id1 = await store.insert(record('first'));
    const id2 = await store.insert(record('second'));
    const manyMissing = Array.from({ length: 1200 }, (_, i) => `missing-${i}`);

    const rawDb = (
      store as unknown as {
        db: {
          run: (
            sql: string,
            params: unknown[],
            cb: (this: { changes: number }, err: Error | null) => void
          ) => void;
        };
      }
    ).db;
    const originalRun = rawDb.run.bind(rawDb);
    const placeholderCounts: number[] = [];
    rawDb.run = (sql, params, cb) => {
      placeholderCounts.push((sql.match(/\?/g) ?? []).length);
      return originalRun(sql, params, cb);
    };

    const deleted = await store.deleteByIds([id1, id2, ...manyMissing]);

    expect(deleted).toBe(2);
    expect(placeholderCounts.length).toBeGreaterThan(1);
    expect(Math.max(...placeholderCounts)).toBeLessThanOrEqual(501);
    expect((await store.query({})).total).toBe(0);
  });
});
