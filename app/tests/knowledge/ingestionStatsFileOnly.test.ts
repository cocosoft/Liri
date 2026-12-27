/**
 * Issue #1440：FileIngestionService.getStats 只统计 raw 顶层文件。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { FileIngestionService } from '@openliri/knowledge/ingestion/FileIngestionService';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-ingest-stats-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('FileIngestionService 统计过滤', () => {
  it('子目录不计入 totalFiles；分类统计与空目录不回归', async () => {
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(join(rawDir, 'inbound'), { recursive: true });
    writeFileSync(join(rawDir, 'a.md'), '# A', 'utf-8');
    writeFileSync(join(rawDir, 'b.txt'), 'B', 'utf-8');
    writeFileSync(
      join(rawDir, 'a.md.meta.json'),
      JSON.stringify({ category: 'note' }),
      'utf-8'
    );

    const svc = new FileIngestionService();
    const stats = await svc.getStats();
    expect(stats.totalFiles).toBe(2);
    expect(stats.categories.note).toBe(1);

    const emptyHome = mkdtempSync(join(tmpdir(), 'kb-ingest-empty-'));
    try {
      setUserDataDirOverride(emptyHome);
      const emptyStats = await new FileIngestionService().getStats();
      expect(emptyStats).toEqual({ totalFiles: 0, categories: {} });
    } finally {
      setUserDataDirOverride(home);
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
