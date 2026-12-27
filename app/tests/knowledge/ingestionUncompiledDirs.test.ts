/**
 * Issue #1479：getUncompiledFiles 仅返回普通 txt/md 文件。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { FileIngestionService } from '@openliri/knowledge/ingestion/FileIngestionService';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-ingest-uncompiled-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('getUncompiledFiles 目录过滤', () => {
  it('目录不被当文件返回；空 raw 目录返回 []', async () => {
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(join(rawDir, 'notes.md'), { recursive: true });
    writeFileSync(join(rawDir, 'a.md'), '# A', 'utf-8');
    writeFileSync(join(rawDir, 'b.txt'), 'B', 'utf-8');
    writeFileSync(join(rawDir, 'c.meta.json'), '{}', 'utf-8');

    const files = await new FileIngestionService().getUncompiledFiles();
    expect(files).toHaveLength(2);
    expect(files).toContain(join(rawDir, 'a.md'));
    expect(files).toContain(join(rawDir, 'b.txt'));
    expect(files).not.toContain(join(rawDir, 'notes.md'));

    const emptyHome = mkdtempSync(
      join(tmpdir(), 'kb-ingest-uncompiled-empty-')
    );
    try {
      setUserDataDirOverride(emptyHome);
      expect(await new FileIngestionService().getUncompiledFiles()).toEqual([]);
    } finally {
      setUserDataDirOverride(home);
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
