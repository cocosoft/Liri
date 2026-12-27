/**
 * GitHub #293：缺少 id/时间戳的 legacy 记忆文件读取回退。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';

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

describe('legacy 记忆文件读取回退（#293）', () => {
  it('缺 id/createdAt/updatedAt 时回退为文件名与合法 Date，且可正常更新', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-legacy-file-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'global'), { recursive: true });
    writeFileSync(
      join(dir, 'global', 'legacy-note.md'),
      '---\nname: Legacy Note\ntype: user_fact\ntags: [legacy]\n---\nlegacy content\n',
      'utf-8'
    );

    const store = new MemoryStoreImpl(dir);
    const memory = await store.readMemory('legacy-note');
    expect(memory).not.toBeNull();
    expect(memory!.id).toBe('legacy-note');
    expect(Number.isNaN(memory!.createdAt.getTime())).toBe(false);
    expect(Number.isNaN(memory!.updatedAt.getTime())).toBe(false);
    expect(Number.isNaN(memory!.metadata.createdAt.getTime())).toBe(false);

    expect(await store.listMemories()).toContain('legacy-note');

    const manager = new MemoryManagerImpl(dir);
    const updated = await manager.updateMemory('legacy-note', {
      content: 'updated legacy content',
    });
    expect(updated.id).toBe('legacy-note');
    expect(updated.content).toBe('updated legacy content');
  });
});
