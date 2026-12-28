/**
 * GlossaryManager.save 失败透传回归（Issue #1766）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir: string | null = null;

afterEach(() => {
  GlossaryManager.getInstance().clear();
  if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = originalDataDir;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('GlossaryManager.save 失败透传', () => {
  it('落盘失败时 save 应 reject 而非静默成功', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'glossary-save-fail-'));
    process.env.LIRI_DATA_DIR = tempDir;
    writeFileSync(join(tempDir, 'glossary'), 'not-a-directory');

    const manager = GlossaryManager.getInstance();
    manager.clear();
    manager.addEntry({
      sourceLang: 'zh',
      targetLang: 'en',
      sourceTerm: '你好',
      targetTerm: 'hello',
    });

    await expect(manager.save()).rejects.toThrow();
  });
});
