/**
 * GlossaryManager 语言 code 含冒号的键隔离回归（issue #2504）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

describe('GlossaryManager 含冒号语言 key（issue #2504）', () => {
  it('getAllEntries 与 save 保真语言 code', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'glossary-colon-lang-'));
    process.env.LIRI_DATA_DIR = tempDir;
    const manager = GlossaryManager.getInstance();
    manager.clear();
    manager.addEntry({
      sourceLang: 'zh:x',
      targetLang: 'en',
      sourceTerm: '你好',
      targetTerm: 'hello',
    });
    manager.addEntry({
      sourceLang: 'zh',
      targetLang: 'en',
      sourceTerm: '世界',
      targetTerm: 'world',
    });

    expect(manager.getAllEntries()).toEqual([
      {
        sourceLang: 'zh:x',
        targetLang: 'en',
        sourceTerm: '你好',
        targetTerm: 'hello',
      },
      {
        sourceLang: 'zh',
        targetLang: 'en',
        sourceTerm: '世界',
        targetTerm: 'world',
      },
    ]);
    expect(manager.exportJSON('zh:x', 'en')).toEqual({ 你好: 'hello' });
    expect(manager.exportJSON('zh', 'en')).toEqual({ 世界: 'world' });

    await manager.save();
    const saved = JSON.parse(
      readFileSync(join(tempDir, 'glossary', 'glossary.json'), 'utf-8')
    ) as Array<{ sourceLang: string; targetLang: string }>;
    expect(
      saved.some((e) => e.sourceLang === 'zh:x' && e.targetLang === 'en')
    ).toBe(true);
  });
});
