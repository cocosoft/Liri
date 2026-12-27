/**
 * GitHub #310：MemoryFileService 路径安全、索引正则转义、frontmatter 序列化。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import {
  deleteMemoryFile,
  updateMemoryIndex,
  writeMemoryFile,
} from '@openliri/infra/memory/services/MemoryFileService';

const dirs: string[] = [];

function makeRoot(): { root: string; memoryDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'memory-file-service-'));
  dirs.push(root);
  const memoryDir = join(root, 'memory');
  mkdirSync(memoryDir, { recursive: true });
  return { root, memoryDir };
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('MemoryFileService 安全与转义（#310）', () => {
  it('拒绝路径穿越的写入与删除，目录外文件不被触碰', async () => {
    const { root, memoryDir } = makeRoot();
    const outside = join(root, 'outside.md');
    writeFileSync(outside, 'keep', 'utf-8');

    await expect(
      writeMemoryFile(memoryDir, '../escaped.md', {}, 'x')
    ).rejects.toThrow(/Unsafe memory filename/);
    expect(existsSync(join(root, 'escaped.md'))).toBe(false);

    await expect(deleteMemoryFile(memoryDir, '../outside.md')).rejects.toThrow(
      /Unsafe memory filename/
    );
    expect(existsSync(outside)).toBe(true);
  });

  it('含正则特殊字符的 title/filename 可更新索引且替换串不解释 $', async () => {
    const { memoryDir } = makeRoot();
    const entrypoint = join(memoryDir, 'MEMORY.md');
    writeFileSync(
      entrypoint,
      '- [C++ [v1.0] (beta) $&](a+b.md) — old hook\n',
      'utf-8'
    );

    await updateMemoryIndex(
      memoryDir,
      'C++ [v1.0] (beta) $&',
      'a+b.md',
      'new hook $&'
    );
    const content = readFileSync(entrypoint, 'utf-8');
    expect(content).toContain('— new hook $&');
    expect(content).not.toContain('old hook');
  });

  it('frontmatter 字符串引号/换行可被 gray-matter 正确读回', async () => {
    const { memoryDir } = makeRoot();
    const name = 'He said "hi"\nnext line';
    await writeMemoryFile(
      memoryDir,
      'quoted.md',
      { name, tags: ['a', 'b'] },
      'body content'
    );

    const parsed = matter(readFileSync(join(memoryDir, 'quoted.md'), 'utf-8'));
    expect(parsed.data.name).toBe(name);
    expect(parsed.data.tags).toEqual(['a', 'b']);
    expect(parsed.content.includes('body content')).toBe(true);
  });
});
