/**
 * Issue #1488：KnowledgeCompiler.cleanupDeletedRawFiles raw 路径拘禁。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let home: string;
let ext: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compiler-cleanup-home-'));
  ext = mkdtempSync(join(tmpdir(), 'kb-compiler-cleanup-ext-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'raw'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, ext]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('KnowledgeCompiler cleanup 路径拘禁', () => {
  it('越界 raw 路径不删除外部文件；合法 raw 清理不回归', async () => {
    const victim = join(ext, 'victim.txt');
    const victimMeta = `${victim}.meta.json`;
    const victimSidecar = `${victim}.locators.json`;
    writeFileSync(victimMeta, JSON.stringify({ pages: [] }), 'utf-8');
    writeFileSync(victimSidecar, '{}', 'utf-8');

    const compiler = new KnowledgeCompiler({} as never);
    const internals = compiler as unknown as {
      cleanupDeletedRawFiles(
        current: Set<string>,
        state: {
          lastCompileAt: number;
          docs: Record<string, { mtime: number; compiledAt: number }>;
        }
      ): Promise<number>;
    };

    const outsideCleaned = await internals.cleanupDeletedRawFiles(new Set(), {
      lastCompileAt: 1,
      docs: { [victim]: { mtime: 1, compiledAt: 1 } },
    });
    expect(outsideCleaned).toBe(0);
    expect(existsSync(victimMeta)).toBe(true);
    expect(existsSync(victimSidecar)).toBe(true);

    const rawDeleted = join(home, 'knowledge', 'raw', 'deleted.txt');
    writeFileSync(
      `${rawDeleted}.meta.json`,
      JSON.stringify({ pages: [] }),
      'utf-8'
    );
    writeFileSync(`${rawDeleted}.locators.json`, '{}', 'utf-8');
    const legalCleaned = await internals.cleanupDeletedRawFiles(new Set(), {
      lastCompileAt: 1,
      docs: { [rawDeleted]: { mtime: 1, compiledAt: 1 } },
    });
    expect(legalCleaned).toBeGreaterThanOrEqual(1);
    expect(existsSync(`${rawDeleted}.meta.json`)).toBe(false);
    expect(existsSync(`${rawDeleted}.locators.json`)).toBe(false);
  });
});
