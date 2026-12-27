/**
 * GitHub #392：updateMemory 强制保留目标 id，忽略 updates.id。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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

describe('updateMemory id 保护（#392）', () => {
  it('传入 updates.id 不改变记忆 id，不产生旧文件/index 残留', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-update-id-guard-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'original content',
      metadata: createMemoryMetadata({ name: 'orig', type: 'user_fact' }),
    });

    const updated = await manager.updateMemory(created.id, {
      id: 'hijacked',
      content: 'updated content',
    });

    expect(updated.id).toBe(created.id);
    expect(await manager.getMemory('hijacked')).toBeNull();
    const all = await manager.getAllMemories();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe(created.id);
    expect(all[0].content).toBe('updated content');
    expect(manager.getRetriever().getMemoryIndex().size).toBe(1);
    expect(manager.getRetriever().getMemoryIndex().has(created.id)).toBe(
      true
    );
  });
});
