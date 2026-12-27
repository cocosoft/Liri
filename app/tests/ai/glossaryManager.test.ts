/**
 * GlossaryManager 持久化与容量边界回归（Issue #1412）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir: string | null = null;

afterEach(() => {
  const manager = GlossaryManager.getInstance();
  manager.clear();
  if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = originalDataDir;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('GlossaryManager 持久化与容量边界', () => {
  it('满 200 条时仍允许更新已有术语，但拒绝新增第 201 条', () => {
    const manager = GlossaryManager.getInstance();
    manager.clear();
    for (let i = 0; i < 200; i++) {
      manager.addEntry({
        sourceLang: 'zh',
        targetLang: 'en',
        sourceTerm: `term-${i}`,
        targetTerm: `value-${i}`,
      });
    }
    expect(manager.size).toBe(200);

    manager.addEntry({
      sourceLang: 'zh',
      targetLang: 'en',
      sourceTerm: 'term-0',
      targetTerm: 'updated-value',
    });
    expect(manager.exportJSON('zh', 'en')['term-0']).toBe('updated-value');
    expect(manager.size).toBe(200);

    manager.addEntry({
      sourceLang: 'zh',
      targetLang: 'en',
      sourceTerm: 'term-extra',
      targetTerm: 'ignored',
    });
    expect(manager.size).toBe(200);
    expect(manager.exportJSON('zh', 'en')['term-extra']).toBeUndefined();
  });

  it('importCSV 支持 BOM/CRLF/带引号逗号，跳过表头空行并正确计数', () => {
    const manager = GlossaryManager.getInstance();
    manager.clear();
    const csv =
      '\uFEFFsourceLang,targetLang,sourceTerm,targetTerm\r\n' +
      'zh,en,"hello, world","你好，世界"\r\n' +
      '\r\n' +
      'zh,en,plain,简单\r\n' +
      ',,,,\r\n';

    const count = manager.importCSV(csv);

    expect(count).toBe(2);
    expect(manager.getAllEntries()).toHaveLength(2);
    expect(manager.exportJSON('zh', 'en')).toEqual({
      'hello, world': '你好，世界',
      plain: '简单',
    });
  });

  it('importCSV 满容量时只统计实际写入的条目', () => {
    const manager = GlossaryManager.getInstance();
    manager.clear();
    for (let i = 0; i < 200; i++) {
      manager.addEntry({
        sourceLang: 'zh',
        targetLang: 'en',
        sourceTerm: `term-${i}`,
        targetTerm: `value-${i}`,
      });
    }

    const count = manager.importCSV('zh,en,term-extra,ignored\n');

    expect(count).toBe(0);
    expect(manager.size).toBe(200);
  });

  it('数据子目录不存在时 save 会自动创建目录并落盘', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-glossary-'));
    process.env.LIRI_DATA_DIR = tempDir;

    const manager = GlossaryManager.getInstance();
    manager.clear();
    manager.addEntry({
      sourceLang: 'zh',
      targetLang: 'en',
      sourceTerm: '你好',
      targetTerm: 'hello',
    });

    await manager.save();

    const file = join(tempDir, 'glossary', 'glossary.json');
    expect(existsSync(file)).toBe(true);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Array<{
      sourceTerm: string;
      targetTerm: string;
    }>;
    expect(parsed).toEqual([
      {
        sourceLang: 'zh',
        targetLang: 'en',
        sourceTerm: '你好',
        targetTerm: 'hello',
      },
    ]);
  });
});
