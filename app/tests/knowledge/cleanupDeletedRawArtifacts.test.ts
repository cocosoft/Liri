/**
 * Issue #139：删除 raw 后同步清理 source chunks 与 lineage。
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
import { LineageStore } from '@openliri/knowledge/lineage/LineageStore';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

const dataDir = mkdtempSync(join(tmpdir(), 'kb-cleanup-data-'));
let home: string;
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

function makePrincipal(): Principal {
  return {
    tenantId: `cleanup-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    userId: 'alice',
    roles: ['user'],
  };
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  previousDataDir = process.env.LIRI_DATA_DIR;
  home = mkdtempSync(join(tmpdir(), 'kb-cleanup-home-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
});

afterEach(() => {
  resetSourceChunkStoreScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('cleanupDeletedRawFiles 清理关联数据', () => {
  it('删除 raw 后同步清理 source chunks 与 lineage，并删除文件产物', async () => {
    const principal = makePrincipal();
    const knowledgeRoot = join(home, 'knowledge');
    const rawDir = join(knowledgeRoot, 'raw');
    mkdirSync(rawDir, { recursive: true });
    const rawPath = join(rawDir, 'gone.pdf');
    const metaPath = `${rawPath}.meta.json`;
    const sidecarPath = `${rawPath}.locators.json`;
    const pagePath = join(knowledgeRoot, 'gone.md');
    writeFileSync(
      metaPath,
      JSON.stringify({ pages: [pagePath], updatedAt: 1 })
    );
    writeFileSync(sidecarPath, '{}');
    writeFileSync(pagePath, '# page');

    const lineage = new LineageStore();
    await runWithPrincipal(principal, async () => {
      const store = getSourceChunkStore();
      await store.replaceForRaw(rawPath, [
        { rawPath, seq: 0, page: 1, text: 'needle deleted raw' },
      ]);
      await lineage.init();
      await lineage.addLinks(
        rawPath,
        [{ artifactType: 'page', artifactId: pagePath }],
        1
      );
    });

    const compiler = new KnowledgeCompiler({} as never, undefined, {
      lineage,
    });
    await runWithPrincipal(principal, async () => {
      await (compiler as unknown as CompilerInternals).cleanupDeletedRawFiles(
        new Set(),
        {
          lastCompileAt: 1,
          docs: { [rawPath]: { mtime: 1, compiledAt: 1 } },
        }
      );
      const chunks = await getSourceChunkStore().search('needle');
      expect(chunks).toEqual([]);
      expect(await lineage.query({ docPath: rawPath })).toEqual([]);
    });
    await lineage.close();

    expect(existsSync(metaPath)).toBe(false);
    expect(existsSync(sidecarPath)).toBe(false);
    expect(existsSync(pagePath)).toBe(false);
  });
});
