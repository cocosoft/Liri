/**
 * Issue #1401：模糊去重空标题不误判重复。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeDedupStrategy } from '@openliri/knowledge/KnowledgeDedupStrategy';

let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-dedup-empty-title-'));
  writeFileSync(join(baseDir, 'b.md'), 'different body', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeDedupStrategy 空标题模糊去重', () => {
  it('空标题相似度 0 不误判；正常模糊匹配不回归', async () => {
    const strategy = new KnowledgeDedupStrategy(baseDir, {
      enableFuzzy: true,
    });
    await strategy.loadIndex([{ title: '', filePath: 'b.md' }]);
    const r = await strategy.check('', 'totally different body');
    expect(r.isDuplicate).toBe(false);
    expect(r.similarity).toBe(0);

    const strategy2 = new KnowledgeDedupStrategy(baseDir, {
      enableFuzzy: true,
    });
    await strategy2.loadIndex([{ title: 'Alpha Beta', filePath: 'b.md' }]);
    const r2 = await strategy2.check('alpha beta', 'totally different body');
    expect(r2.isDuplicate).toBe(true);
  });
});
