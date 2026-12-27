/**
 * Issue #865：无 raw 文件时 compile 仍应清理已删除 raw 的编译产物。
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
import { saveCompileState } from '@openliri/knowledge/compileState';

let home: string;
let dataDir: string;
let previousOverride: string | null;
let previousDataDir: string | undefined;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  previousDataDir = process.env.LIRI_DATA_DIR;
  home = mkdtempSync(join(tmpdir(), 'kb-compile-cleanup-'));
  dataDir = mkdtempSync(join(tmpdir(), 'kb-compile-cleanup-data-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
});

afterEach(() => {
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

describe('无 raw 文件时的编译清理', () => {
  it('清理已删除 raw 的 meta/sidecar/编译页面', async () => {
    const root = join(home, 'knowledge');
    const rawDir = join(root, 'raw');
    mkdirSync(rawDir, { recursive: true });
    const rawPath = join(rawDir, 'gone.pdf');
    const metaPath = `${rawPath}.meta.json`;
    const sidecarPath = `${rawPath}.locators.json`;
    const pagePath = join(root, 'gone.md');
    writeFileSync(
      metaPath,
      JSON.stringify({ pages: [pagePath], updatedAt: 1 })
    );
    writeFileSync(sidecarPath, '{}');
    writeFileSync(pagePath, '# page');
    await saveCompileState({
      lastCompileAt: 1,
      docs: { [rawPath]: { mtime: 1, compiledAt: 1 } },
    });

    const result = await new KnowledgeCompiler({} as never).compile({
      model: 'stub-model',
    });
    expect(result.totalFound).toBe(0);
    expect(result.version).toBeUndefined();
    expect(existsSync(metaPath)).toBe(false);
    expect(existsSync(sidecarPath)).toBe(false);
    expect(existsSync(pagePath)).toBe(false);
  });
});
