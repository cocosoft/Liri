/**
 * Issue #1487：KnowledgeCompiler.collectRawFiles 目录过滤。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compiler-raw-dirs-'));
  setUserDataDirOverride(home);
  const rawDir = join(home, 'knowledge', 'raw');
  mkdirSync(rawDir, { recursive: true });
  writeFileSync(join(rawDir, 'a.md'), '# A', 'utf-8');
  mkdirSync(join(rawDir, 'notes.md'), { recursive: true });
  writeFileSync(join(rawDir, 'x.meta.json'), '{}', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeCompiler collectRawFiles 目录过滤', () => {
  it('目录/伴侣文件不收集；正常文件排序不回归', async () => {
    const compiler = new KnowledgeCompiler({} as never);
    const internals = compiler as unknown as {
      collectRawFiles(): Promise<string[]>;
    };
    const rawDir = join(home, 'knowledge', 'raw');
    const first = await internals.collectRawFiles();
    expect(first).toEqual([join(rawDir, 'a.md')]);

    writeFileSync(join(rawDir, 'b.txt'), 'B', 'utf-8');
    const second = await internals.collectRawFiles();
    expect(second).toEqual([join(rawDir, 'a.md'), join(rawDir, 'b.txt')]);
  });
});
