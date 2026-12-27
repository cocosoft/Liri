/**
 * TranslateHistoryStore 初始化失败恢复回归（Issue #1653）
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';

describe('TranslateHistoryStore 初始化失败恢复', () => {
  it('首次打开失败后排除故障可重试初始化成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'translate-init-'));
    const dbPath = join(dir, 'app.db');
    const store = TranslateHistoryStore.getInstance(dbPath);
    try {
      mkdirSync(dbPath);
      let firstFailed = false;
      try {
        await store.initialize();
      } catch {
        firstFailed = true;
      }
      expect(firstFailed).toBe(true);

      rmSync(dbPath, { recursive: true, force: true });
      await store.initialize();
      const page = await store.query({ page: 1, pageSize: 10 });
      expect(page.total).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
