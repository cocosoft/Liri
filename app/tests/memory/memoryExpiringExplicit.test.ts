/**
 * GitHub #239：getExpiringMemories 必须遵循显式 metadata.expiresAt。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-expiring-explicit-'));
  dirs.push(dir);
  return dir;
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

describe('getExpiringMemories 显式 expiresAt（#239）', () => {
  it('1 小时后到期与已过期的显式记忆均进入 expiring；远未来/普通新记忆不进入', async () => {
    const manager = new MemoryManagerImpl(makeDir());
    const soon = await manager.createMemory({
      content: 'soon expiring',
      metadata: createMemoryMetadata({
        name: 'soon',
        type: 'user_fact',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      }),
    });
    const expired = await manager.createMemory({
      content: 'already expired',
      metadata: createMemoryMetadata({
        name: 'expired',
        type: 'user_fact',
        expiresAt: new Date(Date.now() - 60 * 60 * 1000),
      }),
    });
    const far = await manager.createMemory({
      content: 'far future',
      metadata: createMemoryMetadata({
        name: 'far',
        type: 'user_fact',
        expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      }),
    });
    const fresh = await manager.createMemory({
      content: 'fresh',
      metadata: createMemoryMetadata({ name: 'fresh', type: 'user_fact' }),
    });

    const ids = (await manager.getExpiringMemories()).map((m) => m.id);
    expect(ids).toContain(soon.id);
    expect(ids).toContain(expired.id);
    expect(ids).not.toContain(far.id);
    expect(ids).not.toContain(fresh.id);
  });
});
