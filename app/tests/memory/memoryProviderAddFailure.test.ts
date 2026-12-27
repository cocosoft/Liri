/**
 * GitHub #383：addProvider 新 Provider 初始化失败时不 shutdown 旧 Provider。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import type { MemoryProvider } from '@openliri/infra/memory/MemoryProvider';

const dirs: string[] = [];

function makeManager(): MemoryManagerImpl {
  const dir = mkdtempSync(join(tmpdir(), 'memory-provider-add-'));
  dirs.push(dir);
  return new MemoryManagerImpl(dir);
}

function makeProvider(
  id: string,
  opts: {
    failInit?: boolean;
    onShutdown?: () => void;
  } = {}
): MemoryProvider {
  return {
    id,
    name: id,
    initialize: async () => {
      if (opts.failInit) throw new Error('init failed');
    },
    shutdown: async () => {
      opts.onShutdown?.();
    },
  } as unknown as MemoryProvider;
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

describe('addProvider 原子性（#383）', () => {
  it('新 Provider 初始化失败时旧 Provider 保持当前且未被 shutdown', async () => {
    const manager = makeManager();
    let oldShutdown = 0;
    const oldProvider = makeProvider('old', {
      onShutdown: () => {
        oldShutdown += 1;
      },
    });
    await manager.addProvider(oldProvider);

    const failing = makeProvider('failing', { failInit: true });
    await expect(manager.addProvider(failing)).rejects.toThrow('init failed');

    expect(manager.getProvider()).toBe(oldProvider);
    expect(oldShutdown).toBe(0);
  });

  it('成功替换后旧 Provider 被 shutdown，当前指向新实例', async () => {
    const manager = makeManager();
    let oldShutdown = 0;
    const oldProvider = makeProvider('old2', {
      onShutdown: () => {
        oldShutdown += 1;
      },
    });
    const newProvider = makeProvider('new2');
    await manager.addProvider(oldProvider);
    await manager.addProvider(newProvider);

    expect(manager.getProvider()).toBe(newProvider);
    expect(oldShutdown).toBe(1);
  });
});
