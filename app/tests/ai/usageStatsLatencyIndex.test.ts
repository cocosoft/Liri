import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataDir,
  resolveDbPath,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { UsageStatsService } from '../../src/ai/models/UsageStatsService.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-usage-index-'));
  setUserDataDirOverride(root);
  mkdirSync(resolveDataDir(), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 临时目录清理失败交给系统回收
  }
});

describe('Phase 35：用量延迟百分位索引', () => {
  it('model_usage_logs 初始化时创建 latency 单列与 owner+latency 复合索引', async () => {
    await UsageStatsService.openAt(resolveDbPath());
    const db = new Database(resolveDbPath(), { readonly: true });
    try {
      const rows = db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'model_usage_logs'"
        )
        .all() as Array<{ name: string }>;
      const names = rows.map((r) => r.name);
      expect(names).toContain('idx_usage_logs_latency');
      expect(names).toContain('idx_usage_logs_owner_latency');
    } finally {
      db.close();
    }
  });
});
