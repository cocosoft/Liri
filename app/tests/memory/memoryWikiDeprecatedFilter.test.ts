/**
 * GitHub #277：rebuildMemoryWiki 过滤 deprecatedBy 记忆，与 MEMORY.md / 检索口径一致。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Memory } from '@openliri/infra/memory/types/Memory';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import { rebuildMemoryWiki } from '@openliri/infra/memory/services/MemoryWikiService';

const dirs: string[] = [];

function makeMemory(
  id: string,
  overrides: Partial<Memory['metadata']> = {}
): Memory {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id,
    content: `content ${id}`,
    metadata: createMemoryMetadata({
      name: id,
      type: 'decision',
      ...overrides,
    }),
    createdAt: now,
    updatedAt: now,
  };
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

describe('wiki 表示层过滤 deprecatedBy（#277）', () => {
  it('已弃用记忆不进入主题页与 entries 统计', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-wiki-deprecated-'));
    dirs.push(root);
    const memoryDir = join(root, 'memory');
    mkdirSync(join(memoryDir, 'global'), { recursive: true });
    for (const id of ['active-one', 'deprecated-one']) {
      writeFileSync(join(memoryDir, 'global', `${id}.md`), `# ${id}\n`);
    }

    const report = await rebuildMemoryWiki(memoryDir, [
      makeMemory('active-one'),
      makeMemory('deprecated-one', { deprecatedBy: 'active-one' }),
    ]);

    expect(report.entries).toBe(1);
    const page = readFileSync(
      join(memoryDir, 'global', 'wiki', 'decision.md'),
      'utf-8'
    );
    expect(page).toContain('active-one.md');
    expect(page).not.toContain('deprecated-one.md');
  });
});
