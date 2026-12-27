/**
 * GitHub #593：wiki 新页面写入失败时，不得先删除旧生成页。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rebuildMemoryWiki } from '@openliri/infra/memory/services/MemoryWikiService';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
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

describe('wiki 写入失败保留旧生成页（#593）', () => {
  it('新页面目标被目录占用导致写失败 ⇒ reject 且旧 reference.md 仍存在', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-wiki-fail-'));
    dirs.push(root);
    mkdirSync(join(root, 'global'), { recursive: true });
    writeFileSync(join(root, 'global', 'm1.md'), 'body', 'utf-8');
    const now = new Date();
    const base: Memory = {
      id: 'm1',
      content: 'wiki source content',
      metadata: createMemoryMetadata({ name: 'm1', type: 'reference' }),
      createdAt: now,
      updatedAt: now,
    };

    await rebuildMemoryWiki(root, [base]);
    const wikiDir = join(root, 'global', 'wiki');
    expect(existsSync(join(wikiDir, 'reference.md'))).toBe(true);

    // 新类型页面目标路径故意预占为目录 ⇒ writeFileAtomic rename 失败
    mkdirSync(join(wikiDir, 'decision.md'));
    const next: Memory = {
      ...base,
      metadata: { ...base.metadata, type: 'decision' },
    };
    await expect(rebuildMemoryWiki(root, [next])).rejects.toThrow();
    expect(existsSync(join(wikiDir, 'reference.md'))).toBe(true);
  });
});
