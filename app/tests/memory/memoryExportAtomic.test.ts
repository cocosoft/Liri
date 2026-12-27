/**
 * GitHub #910：exportMemoryAsMarkdown 原子写，失败不破坏已有导出。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

describe('exportMemoryAsMarkdown 原子写（#910）', () => {
  it('二次导出写入失败时既有导出保持完整且无残留 tmp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-export-atomic-'));
    dirs.push(root);
    const manager = new MemoryManagerImpl(join(root, 'memory'));
    const created = await manager.createMemory({
      content: 'export atomic content',
      metadata: createMemoryMetadata({ name: 'exp', type: 'decision' }),
    });
    const exportDir = join(root, 'exports');
    const exportPath = await manager.exportMemoryAsMarkdown(
      created.id,
      exportDir
    );
    const initial = readFileSync(exportPath, 'utf-8');

    const originalWriteFile = fsPromises.writeFile;
    let injected = false;
    (fsPromises as unknown as { writeFile: typeof fsPromises.writeFile }).writeFile =
      (async (...args: Parameters<typeof fsPromises.writeFile>) => {
        const target = args[0];
        if (
          typeof target === 'string' &&
          resolve(target).startsWith(resolve(exportPath))
        ) {
          injected = true;
          await originalWriteFile(target, 'PARTIAL', 'utf-8');
          throw new Error('disk full');
        }
        return originalWriteFile(...args);
      }) as typeof fsPromises.writeFile;
    try {
      await expect(
        manager.exportMemoryAsMarkdown(created.id, exportDir)
      ).rejects.toThrow(/disk full/);
    } finally {
      (fsPromises as unknown as { writeFile: typeof fsPromises.writeFile }).writeFile =
        originalWriteFile;
    }

    expect(injected).toBe(true);
    expect(readFileSync(exportPath, 'utf-8')).toBe(initial);
    expect(readdirSync(exportDir).some((f) => f.endsWith('.tmp'))).toBe(false);
  });
});
