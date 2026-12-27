/**
 * GitHub #1111：单个非法 YAML frontmatter 不应中断 listMemoryFiles 其余文件。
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

describe('listMemoryFiles 非法 YAML 容错（#1111）', () => {
  it('跳过坏 frontmatter 文件并继续列出后续合法文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-list-bad-yaml-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, '00-bad.md'),
      '---\nname: [unclosed\ntype: decision\n---\nbody\n',
      'utf-8'
    );
    writeFileSync(
      join(dir, '99-good.md'),
      '---\nname: Good\ntype: reference\ndescription: ok\n---\nbody\n',
      'utf-8'
    );

    const files = await listMemoryFiles(dir);
    expect(files.map((f) => f.filename)).toEqual(['99-good.md']);
    expect(files[0]?.title).toBe('Good');
  });
});
