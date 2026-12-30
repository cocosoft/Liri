/**
 * KnowledgeDedupStrategy.remove 清理同一文件全部 hash 回归（issue #2248）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeDedupStrategy } from '@openliri/knowledge/KnowledgeDedupStrategy';

let dir: string;
let strategy: KnowledgeDedupStrategy;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-dedup-remove-all-'));
  strategy = new KnowledgeDedupStrategy(dir, { enableFuzzy: false });
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('KnowledgeDedupStrategy.remove（issue #2248）', () => {
  it('同一 filePath 注册多个 hash 后 remove 全部清除', async () => {
    strategy.register('T', 'a.md', 'old');
    strategy.register('T', 'a.md', 'new');
    strategy.remove('a.md');
    expect(await strategy.check('T', 'old')).toMatchObject({
      isDuplicate: false,
    });
    expect(await strategy.check('T', 'new')).toMatchObject({
      isDuplicate: false,
    });
  });
});
