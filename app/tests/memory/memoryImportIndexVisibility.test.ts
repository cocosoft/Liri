/**
 * GitHub #772：importMemoryFromMarkdown 导入后顶层索引/摘要缓存/锁收口。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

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

describe('导入记忆顶层索引可见性（#772）', () => {
  it('导入后 MEMORY.md 含导入 id 且可读回，无残留锁', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-import-index-'));
    dirs.push(root);
    const dir = join(root, 'memory');
    const manager = new MemoryManagerImpl(dir);
    await manager.createMemory({
      content: 'existing content',
      metadata: createMemoryMetadata({ name: 'existing', type: 'decision' }),
    });
    await manager.cleanupExpiredMemories();

    const importFile = join(root, 'to-import.md');
    writeFileSync(
      importFile,
      '---\nid: imported-note\nname: Imported\ntype: reference\n---\nimported body\n',
      'utf-8'
    );
    const id = await manager.importMemoryFromMarkdown(importFile);
    expect(id).toBe('imported-note');

    const index = readFileSync(join(dir, 'global', 'MEMORY.md'), 'utf-8');
    expect(index).toContain(`${id}.md`);
    const imported = await manager.getMemory(id);
    expect(imported?.content).toBe('imported body');
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });
});
