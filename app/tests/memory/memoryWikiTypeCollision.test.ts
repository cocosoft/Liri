/**
 * GitHub #852：类型 sanitize 后同名不覆盖 wiki 主题页。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rebuildMemoryWiki } from '@openliri/infra/memory/services/MemoryWikiService';
import type { Memory } from '@openliri/infra/memory/types/Memory';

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

function mem(id: string, type: string): Memory {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    id,
    content: `content ${id}`,
    metadata: {
      name: id,
      description: '',
      type,
      createdAt: now,
      updatedAt: now,
    },
    createdAt: now,
    updatedAt: now,
  };
}

describe('wiki 类型文件名冲突（#852）', () => {
  it('a/b 与 a:b 生成两张主题页且各自包含链接', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-wiki-collision-'));
    dirs.push(root);
    const memoryDir = join(root, 'memory');
    mkdirSync(join(memoryDir, 'global'), { recursive: true });
    writeFileSync(join(memoryDir, 'global', 'm1.md'), '# m1\n');
    writeFileSync(join(memoryDir, 'global', 'm2.md'), '# m2\n');

    const report = await rebuildMemoryWiki(memoryDir, [
      mem('m1', 'a/b'),
      mem('m2', 'a:b'),
    ]);
    expect(report.pages).toBe(2);
    expect(report.entries).toBe(2);

    const wikiDir = join(memoryDir, 'global', 'wiki');
    const typePages = readdirSync(wikiDir).filter(
      (f) => f.endsWith('.md') && f !== 'INDEX.md'
    );
    expect(typePages).toHaveLength(2);
    const all = typePages
      .map((f) => readFileSync(join(wikiDir, f), 'utf-8'))
      .join('\n');
    expect(all).toContain('(../m1.md)');
    expect(all).toContain('(../m2.md)');
  });
});
