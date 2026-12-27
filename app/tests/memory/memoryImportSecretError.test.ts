/**
 * GitHub #348：importMemoryFromMarkdown 保留 MEMORY_SECRET_REJECTED 错误码。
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

describe('importMemoryFromMarkdown 密钥错误码（#348）', () => {
  it('含密钥导入抛 AppError code=MEMORY_SECRET_REJECTED 且不落盘', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-import-secret-'));
    dirs.push(root);
    const importDir = join(root, 'imports');
    mkdirSync(importDir, { recursive: true });
    const markdownPath = join(importDir, 'secret.md');
    writeFileSync(
      markdownPath,
      '---\nname: imported\ntype: reference\n---\n\nkey sk-proj-abcdefghijklmnopqrstuvwxyz123456\n',
      'utf-8'
    );
    const manager = new MemoryManagerImpl(join(root, 'memory'));

    let caught: unknown;
    try {
      await manager.importMemoryFromMarkdown(markdownPath);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    expect((caught as { code?: string }).code).toBe('MEMORY_SECRET_REJECTED');
    expect(await manager.getAllMemories()).toHaveLength(0);
  });
});
