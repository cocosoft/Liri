/**
 * Issue #1037：cleanupDeletedRawFiles 不得删除知识根目录外的 meta.pages 路径。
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
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { resetSourceChunkStoreScopedForTest } from '@openliri/knowledge/source/SourceChunkStore';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let home: string;
let dataDir: string;
let previousOverride: string | null;
let previousDataDir: string | undefined;

interface CompilerInternals {
  cleanupDeletedRawFiles(
    currentRawFiles: Set<string>,
    compileState: {
      lastCompileAt: number;
      docs: Record<string, { mtime: number; compiledAt: number }>;
    } | null
  ): Promise<number>;
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  previousDataDir = process.env.LIRI_DATA_DIR;
  home = mkdtempSync(join(tmpdir(), 'kb-cleanup-pages-'));
  dataDir = mkdtempSync(join(tmpdir(), 'kb-cleanup-pages-data-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
  resetSourceChunkStoreScopedForTest();
});

afterEach(() => {
  resetSourceChunkStoreScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, dataDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('cleanupDeletedRawFiles meta.pages 路径拘禁', () => {
  it('忽略根外与非字符串页面，仅删除根内页面', async () => {
    const principal: Principal = {
      tenantId: `cleanup-pages-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      userId: 'alice',
      roles: ['user'],
    };
    const rawDir = join(home, 'knowledge', 'raw');
    const compiledDir = join(home, 'knowledge', 'compiled');
    mkdirSync(rawDir, { recursive: true });
    mkdirSync(compiledDir, { recursive: true });
    const rawPath = join(rawDir, 'gone.pdf');
    const metaPath = `${rawPath}.meta.json`;
    const insidePage = join(compiledDir, 'page.md');
    const outsideSentinel = join(home, 'outside-sentinel.txt');
    writeFileSync(insidePage, '# page', 'utf-8');
    writeFileSync(outsideSentinel, 'keep me', 'utf-8');
    writeFileSync(
      metaPath,
      JSON.stringify({ pages: [insidePage, outsideSentinel, 123] }),
      'utf-8'
    );

    const compiler = new KnowledgeCompiler({} as never);
    await runWithPrincipal(principal, async () => {
      await (compiler as unknown as CompilerInternals).cleanupDeletedRawFiles(
        new Set(),
        {
          lastCompileAt: 1,
          docs: { [rawPath]: { mtime: 1, compiledAt: 1 } },
        }
      );
    });
    expect(existsSync(insidePage)).toBe(false);
    expect(existsSync(outsideSentinel)).toBe(true);
    expect(existsSync(metaPath)).toBe(false);
  });
});
