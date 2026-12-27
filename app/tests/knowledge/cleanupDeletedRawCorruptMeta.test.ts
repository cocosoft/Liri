/**
 * Issue #968：损坏 meta.json 不应阻断 sidecar/source chunks/lineage 清理。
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
import {
  getSourceChunkStore,
  resetSourceChunkStoreScopedForTest,
} from '@openliri/knowledge/source/SourceChunkStore';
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
  home = mkdtempSync(join(tmpdir(), 'kb-cleanup-corrupt-'));
  dataDir = mkdtempSync(join(tmpdir(), 'kb-cleanup-corrupt-data-'));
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

describe('cleanupDeletedRawFiles 损坏 meta', () => {
  it('meta 损坏仍清理 meta/sidecar/source chunks', async () => {
    const principal: Principal = {
      tenantId: `cleanup-corrupt-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      userId: 'alice',
      roles: ['user'],
    };
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    const rawPath = join(rawDir, 'gone.pdf');
    const metaPath = `${rawPath}.meta.json`;
    const sidecarPath = `${rawPath}.locators.json`;
    writeFileSync(metaPath, '{bad', 'utf-8');
    writeFileSync(sidecarPath, '{}', 'utf-8');

    const compiler = new KnowledgeCompiler({} as never);
    await runWithPrincipal(principal, async () => {
      const store = getSourceChunkStore();
      await store.replaceForRaw(rawPath, [
        { rawPath, seq: 0, page: 1, text: 'needle corrupt meta' },
      ]);
      await (compiler as unknown as CompilerInternals).cleanupDeletedRawFiles(
        new Set(),
        {
          lastCompileAt: 1,
          docs: { [rawPath]: { mtime: 1, compiledAt: 1 } },
        }
      );
      expect(await store.search('needle')).toEqual([]);
    });
    expect(existsSync(metaPath)).toBe(false);
    expect(existsSync(sidecarPath)).toBe(false);
  });
});
