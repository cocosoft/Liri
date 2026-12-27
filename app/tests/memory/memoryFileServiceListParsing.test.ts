/**
 * GitHub #1093：listMemoryFiles 正确解析含单引号/连字符的 frontmatter 字段。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listMemoryFiles,
  writeMemoryFile,
} from '@openliri/infra/memory/services/MemoryFileService';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('listMemoryFiles frontmatter 解析（#1093）', () => {
  it('保留含单引号的 name/description 与含连字符的 type', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-list-parse-'));
    dirs.push(dir);
    await writeMemoryFile(
      dir,
      'pref.md',
      {
        name: "User's preference",
        type: 'custom-type',
        description: "Don't change",
      },
      'body\n'
    );
    const files = await listMemoryFiles(dir);
    expect(files).toHaveLength(1);
    expect(files[0].title).toBe("User's preference");
    expect(files[0].type).toBe('custom-type');
    expect(files[0].description).toBe("Don't change");
  });
});
