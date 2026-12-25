import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionLock } from '../../../packages/service/src/session/SessionLock';

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'session-lock-lease-'));
  dirs.push(dir);
  return dir;
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('SessionLock 租约续期与安全过期', () => {
  it('短 TTL 下持有者自动续租，第二实例无法抢锁；释放后可接管', async () => {
    const dir = newDir();
    const lockA = new SessionLock({
      lockDir: dir,
      leaseTtlMs: 180,
      renewIntervalMs: 40,
      staleThreshold: 60,
      timeout: 300,
      retryInterval: 20,
    });
    const lockB = new SessionLock({
      lockDir: dir,
      leaseTtlMs: 180,
      renewIntervalMs: 40,
      staleThreshold: 60,
      timeout: 120,
      retryInterval: 20,
    });
    const acquired = await lockA.acquire('sess-lease');
    expect(acquired.success).toBe(true);
    try {
      // 持续超过 TTL，靠自动续租保持持有
      await sleep(320);
      const blocked = await lockB.acquire('sess-lease');
      expect(blocked.success).toBe(false);
      expect(await lockA.isLocked('sess-lease')).toBe(true);
      expect(await lockB.renew('sess-lease')).toBe(false);
      expect(await lockB.getCurrentHolder('sess-lease')).toBe(
        acquired.holder ?? null
      );
    } finally {
      await lockA.release('sess-lease');
    }
    const takeover = await lockB.acquire('sess-lease');
    expect(takeover.success).toBe(true);
    await lockB.release('sess-lease');
  });

  it('旧格式（无 expiresAt）与过期租约均可安全接管；非持有者 renew 失败', async () => {
    const dir = newDir();
    const lock = new SessionLock({
      lockDir: dir,
      staleThreshold: 100,
      leaseTtlMs: 5000,
      renewIntervalMs: 1000,
      timeout: 500,
      retryInterval: 20,
    });

    writeFileSync(
      join(dir, 's-old.lock'),
      JSON.stringify({ holder: 'dead-old', acquiredAt: Date.now() - 1000 })
    );
    const oldTaken = await lock.acquire('s-old');
    expect(oldTaken.success).toBe(true);
    expect(await lock.getCurrentHolder('s-old')).toBe(oldTaken.holder ?? null);
    expect(await lock.renew('s-old')).toBe(true);
    await lock.release('s-old');

    writeFileSync(
      join(dir, 's-expired.lock'),
      JSON.stringify({
        holder: 'dead-expired',
        acquiredAt: Date.now(),
        expiresAt: Date.now() - 1,
      })
    );
    const expiredTaken = await lock.acquire('s-expired');
    expect(expiredTaken.success).toBe(true);
    expect(await lock.getCurrentHolder('s-expired')).toBe(
      expiredTaken.holder ?? null
    );
    await lock.release('s-expired');

    const other = new SessionLock({
      lockDir: dir,
      leaseTtlMs: 5000,
      timeout: 100,
      retryInterval: 20,
    });
    const held = await lock.acquire('s-owned');
    expect(held.success).toBe(true);
    expect(await other.renew('s-owned')).toBe(false);
    expect(await lock.getCurrentHolder('s-owned')).toBe(held.holder ?? null);
    await lock.release('s-owned');
  });
});
