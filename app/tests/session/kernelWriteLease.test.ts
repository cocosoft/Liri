/**
 * 内核写锁协调、fencing 与句柄池生命周期（T2）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { SessionHandlePool } from '@modules/session/kernel/SessionHandlePool';
import {
  KERNEL_METRIC,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import {
  SessionAlreadyOwnedError,
  type SessionEventInput,
} from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-write-lease-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  kernelMetrics.reset();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function msg(content: string): SessionEventInput<'user/message'> {
  return {
    type: 'user/message',
    time: 1700000000000,
    data: { content, messageId: `m-${content}` },
    schemaVersion: 1,
  };
}

async function readEvents(
  port: JsonlSessionPersistence,
  sessionId: string
): Promise<Array<{ seq: number; type: string }>> {
  const reader = await port.openReadOnly(sessionId);
  const out: Array<{ seq: number; type: string }> = [];
  try {
    for await (const e of reader.readAll()) out.push(e);
  } finally {
    await reader.close();
  }
  return out;
}

describe('内核写锁协调与 fencing（T2）', () => {
  test('死进程陈旧锁可被协调回收；新锁载荷带 leaseEpoch/nonce', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const first = await port.openForWrite('s-stale');
    await first.close();
    const sessionDir = join(kernelRoot, 's_s-stale');
    await fs.writeFile(
      join(sessionDir, '.writer.lock'),
      JSON.stringify({
        pid: 999999,
        startedAt: 1,
        processStartedAt: 1,
        nonce: 'dead-owner',
        leaseEpoch: 1,
      }),
      'utf-8'
    );
    const second = await port.openForWrite('s-stale');
    const lockRaw = await fs.readFile(
      join(sessionDir, '.writer.lock'),
      'utf-8'
    );
    const lock = JSON.parse(lockRaw) as {
      nonce?: string;
      leaseEpoch?: number;
      pid?: number;
    };
    expect(lock.nonce).toBeTruthy();
    expect(lock.nonce).not.toBe('dead-owner');
    expect(typeof lock.leaseEpoch).toBe('number');
    expect(lock.leaseEpoch).toBeGreaterThan(1);
    expect(lock.pid).toBe(process.pid);
    await second.close();
  });

  test('损坏锁文件 fail-closed（不自动破锁）', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const first = await port.openForWrite('s-bad-lock');
    await first.close();
    const sessionDir = join(kernelRoot, 's_s-bad-lock');
    await fs.writeFile(join(sessionDir, '.writer.lock'), '{not-json', 'utf-8');
    await expect(port.openForWrite('s-bad-lock')).rejects.toBeInstanceOf(
      SessionAlreadyOwnedError
    );
    await fs.rm(join(sessionDir, '.writer.lock'), { force: true });
    const recovered = await port.openForWrite('s-bad-lock');
    await recovered.close();
  });

  test('fencing：锁被替换后 append 返回 SESSION_OWNERSHIP_LOST、不写入且不误删新锁', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const handle = await port.openForWrite('s-fence');
    expect(await handle.append(msg('one'))).toEqual({ ok: true, seq: 1 });
    const sessionDir = join(kernelRoot, 's_s-fence');
    const lockPath = join(sessionDir, '.writer.lock');
    const attacker = JSON.stringify({
      pid: process.pid,
      startedAt: 1,
      processStartedAt: 1,
      nonce: 'attacker-nonce',
      leaseEpoch: 999,
    });
    await fs.writeFile(lockPath, attacker, 'utf-8');

    const lost = await handle.append(msg('two'));
    expect(lost.ok).toBe(false);
    if (!lost.ok) {
      expect(lost.code).toBe('SESSION_OWNERSHIP_LOST');
      expect(lost.message).toContain('ownership lost');
    }
    const again = await handle.append(msg('three'));
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('SESSION_OWNERSHIP_LOST');
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.ownershipLost]
    ).toBeGreaterThanOrEqual(1);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.writerPoisoned]
    ).toBeGreaterThanOrEqual(1);

    let closeError: unknown;
    try {
      await handle.close();
    } catch (e) {
      closeError = e;
    }
    expect(closeError).toBeInstanceOf(Error);
    // 释放不得删除他人替换的锁
    expect(await fs.readFile(lockPath, 'utf-8')).toBe(attacker);
    const events = await readEvents(port, 's-fence');
    expect(events.map((e) => e.seq)).toEqual([1]);
    await fs.rm(lockPath, { force: true });
  });

  test('句柄池空闲释放与 flushAll 失败聚合', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const pool = new SessionHandlePool(port);
    await pool.append('s-idle', msg('idle'));
    expect(pool.openSessionCount).toBe(1);
    await expect(port.openForWrite('s-idle')).rejects.toBeInstanceOf(
      SessionAlreadyOwnedError
    );
    const released = await pool.releaseIdleHandles(0);
    expect(released).toBe(1);
    expect(pool.openSessionCount).toBe(0);
    const external = await port.openForWrite('s-idle');
    await external.close();
    await pool.closeAll();

    let bFlushed = false;
    const fakePort = {
      openForWrite: async (sessionId: string) => ({
        sessionId,
        generation: 1,
        append: async () => ({ ok: true, seq: 1 }),
        flush: async () => {
          if (sessionId === 's-a') throw new Error('flush-a-failed');
          bFlushed = true;
        },
        close: async () => {},
      }),
      openReadOnly: async () => {
        throw new Error('not used');
      },
      delete: async () => {},
      list: async () => [],
    } as never;
    const failingPool = new SessionHandlePool(fakePort);
    await failingPool.append('s-a', msg('a'));
    await failingPool.append('s-b', msg('b'));
    await expect(failingPool.flushAll()).rejects.toThrow('flush-a-failed');
    expect(bFlushed).toBe(true);
    await failingPool.closeAll();
  });
});
