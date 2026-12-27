/**
 * GitHub #696：restoreMemoryData 校验备份目录并在失败时保持当前记忆不变。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cp } from 'node:fs/promises';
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

describe('restoreMemoryData 安全恢复（#696）', () => {
  it('备份路径为普通文件时 reject，当前记忆仍可读', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-restore-safety-'));
    dirs.push(root);
    const nested = join(root, 'nested');
    const dir = join(nested, 'memory');
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'keep me safe',
      metadata: createMemoryMetadata({ name: 'keep', type: 'decision' }),
    });
    await manager.getAllMemories();

    const backupFile = join(root, 'not-a-dir.md');
    writeFileSync(backupFile, 'file');
    await expect(manager.restoreMemoryData(backupFile)).rejects.toThrow();
    const all = await manager.getAllMemories();
    expect(all.map((m) => m.id)).toContain(created.id);
    expect(all.find((m) => m.id === created.id)?.content).toBe('keep me safe');
  });

  it('合法目录备份恢复替换内容且无 staging/rollback 残留', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-restore-success-'));
    dirs.push(root);
    const nested = join(root, 'nested');
    const dir = join(nested, 'memory');
    const manager = new MemoryManagerImpl(dir);
    const first = await manager.createMemory({
      content: 'backup content',
      metadata: createMemoryMetadata({ name: 'first', type: 'decision' }),
    });
    await manager.getAllMemories();

    const backupDir = join(root, 'backup');
    await cp(dir, backupDir, { recursive: true });

    const second = await manager.createMemory({
      content: 'later content',
      metadata: createMemoryMetadata({ name: 'second', type: 'decision' }),
    });
    await manager.getAllMemories();
    await manager.restoreMemoryData(backupDir);

    const all = await manager.getAllMemories();
    expect(all.map((m) => m.id)).toEqual([first.id]);
    expect(all.map((m) => m.id)).not.toContain(second.id);
    const leftovers = readdirSync(nested).filter((name) =>
      name.startsWith('.memory-restore-')
    );
    expect(leftovers).toEqual([]);
  });
});
