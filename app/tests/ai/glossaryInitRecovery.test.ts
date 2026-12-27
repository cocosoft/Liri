/**
 * GlossaryManager 初始化失败恢复回归（Issue #1706）
 */
import { afterEach, describe, it, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir: string | null = null;

afterEach(() => {
  const manager = GlossaryManager.getInstance();
  manager.clear();
  (manager as unknown as { initialized: boolean }).initialized = false;
  if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = originalDataDir;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('GlossaryManager 初始化失败恢复', () => {
  it('首次加载损坏 JSON 后修复文件可再次 initialize 成功', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-glossary-init-'));
    process.env.LIRI_DATA_DIR = tempDir;
    const glossaryDir = join(tempDir, 'glossary');
    mkdirSync(glossaryDir, { recursive: true });
    const filePath = join(glossaryDir, 'glossary.json');
    writeFileSync(filePath, '{invalid', 'utf-8');

    const manager = GlossaryManager.getInstance();
    manager.clear();
    (manager as unknown as { initialized: boolean }).initialized = false;

    await manager.initialize();
    expect(manager.size).toBe(0);

    writeFileSync(
      filePath,
      JSON.stringify([
        {
          sourceLang: 'zh',
          targetLang: 'en',
          sourceTerm: '你好',
          targetTerm: 'hello',
        },
      ]),
      'utf-8'
    );
    await manager.initialize();
    expect(manager.size).toBe(1);
    expect(manager.exportJSON('zh', 'en')['你好']).toBe('hello');
  });
});
