/**
 * GitHub #708：MemoryFileService.listMemoryFiles 兼容 CRLF frontmatter。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listMemoryFiles } from '@openliri/infra/memory/services/MemoryFileService';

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

describe('MemoryFileService CRLF frontmatter（#708）', () => {
  it('CRLF 文件正常列出并解析 type/title/description（无尾部 \\r）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-file-crlf-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'crlf.md'),
      '---\r\nname: CRLF Note\r\ntype: reference\r\ndescription: desc\r\n---\r\nbody\r\n',
      'utf-8'
    );

    const files = await listMemoryFiles(dir);
    expect(files).toEqual([
      {
        filename: 'crlf.md',
        type: 'reference',
        title: 'CRLF Note',
        description: 'desc',
      },
    ]);
  });
});
