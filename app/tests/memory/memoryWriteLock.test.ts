/**
 * GitHub #579：跨进程记忆写锁（互斥/超时/陈旧锁/释放所有权）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireMemoryWriteLock,
  withMemoryWriteLock,
} from '@openliri/infra/memory/utils/MemoryWriteLock';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-write-lock-'));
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

describe('跨进程记忆写锁（#579）', () => {
  it('独占互斥：第二个超时拒绝，释放后可获取；release 幂等', async () => {
    const dir = makeDir();
    const first = await acquireMemoryWriteLock(dir);
    await expect(
      acquireMemoryWriteLock(dir, { timeoutMs: 40, pollMs: 5 })
    ).rejects.toThrow(/超时/);
    await first.release();
    await first.release();
    const second = await acquireMemoryWriteLock(dir, { timeoutMs: 100 });
    await second.release();
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });

  it('withMemoryWriteLock 并发任务串行执行', async () => {
    const dir = makeDir();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const p1 = withMemoryWriteLock(dir, async () => {
      events.push('enter1');
      await gate;
      events.push('leave1');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const p2 = withMemoryWriteLock(dir, async () => {
      events.push('enter2');
      events.push('leave2');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['enter1']);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(events).toEqual(['enter1', 'leave1', 'enter2', 'leave2']);
  });

  it('MemoryManager 并发 create 串行完成且无残留锁文件', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const [a, b] = await Promise.all([
      manager.createMemory({
        content: 'lock manager alpha',
        metadata: createMemoryMetadata({ name: 'a', type: 'decision' }),
      }),
      manager.createMemory({
        content: 'lock manager beta',
        metadata: createMemoryMetadata({ name: 'b', type: 'decision' }),
      }),
    ]);
    const all = await manager.getAllMemories();
    expect(all.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });

  it('陈旧锁可抢占，release 不删除他人 token 锁', async () => {
    const dir = makeDir();
    const lockPath = join(dir, '.memory-write.lock');
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 1,
        token: 'old',
        acquiredAt: '2020-01-01T00:00:00.000Z',
      })
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    const stale = await acquireMemoryWriteLock(dir, { staleMs: 100 });
    await stale.release();
    expect(existsSync(lockPath)).toBe(false);

    const owner = await acquireMemoryWriteLock(dir);
    writeFileSync(lockPath, JSON.stringify({ pid: 2, token: 'other' }));
    await owner.release();
    expect(existsSync(lockPath)).toBe(true);
  });
});
