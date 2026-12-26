import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompactionLockStore } from '../../../packages/context-engine/src/context-engine/compaction/CompactionLockStore';

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-compaction-lock-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CompactionLockStore 过期锁主动清扫', () => {
  it('sweepStale 删除过期/损坏旧锁、保留新鲜锁', () => {
    const dir = newDir();
    const locksDir = join(dir, 'compaction-locks');
    mkdirSync(locksDir, { recursive: true });
    const oldTime = new Date(Date.now() - 2 * 30 * 24 * 60 * 60 * 1000);
    const oldLock = join(locksDir, 'old-session.lock');
    writeFileSync(
      oldLock,
      JSON.stringify({ compactionId: 'x', startedAt: oldTime.getTime() })
    );
    utimesSync(oldLock, oldTime, oldTime);
    const corruptedOld = join(locksDir, 'corrupt-old.lock');
    writeFileSync(corruptedOld, '{bad json');
    utimesSync(corruptedOld, oldTime, oldTime);
    const freshLock = join(locksDir, 'fresh.lock');
    writeFileSync(
      freshLock,
      JSON.stringify({ compactionId: 'y', startedAt: Date.now() })
    );

    const store = new CompactionLockStore(dir);
    const result = store.sweepStale();
    expect(result.removed.sort()).toEqual([
      'corrupt-old.lock',
      'old-session.lock',
    ]);
    expect(result.kept).toEqual(['fresh.lock']);
    expect(existsSync(oldLock)).toBe(false);
    expect(existsSync(corruptedOld)).toBe(false);
    expect(existsSync(freshLock)).toBe(true);
  });

  it('不清理当前进程 active 会话的锁；acquire/release 仍正常', () => {
    const dir = newDir();
    const locksDir = join(dir, 'compaction-locks');
    mkdirSync(locksDir, { recursive: true });
    const store = new CompactionLockStore(dir);
    const lockId = store.tryAcquire('active-session');
    expect(lockId).not.toBeNull();
    const activeLock = join(locksDir, 'active-session.lock');
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(activeLock, oldTime, oldTime);
    // 改内容 startedAt 也为旧值，但 activeSessions 仍持有 ⇒ 不清理
    writeFileSync(
      activeLock,
      JSON.stringify({ compactionId: lockId, startedAt: oldTime.getTime() })
    );
    utimesSync(activeLock, oldTime, oldTime);
    const swept = store.sweepStale();
    expect(swept.removed).not.toContain('active-session.lock');
    expect(existsSync(activeLock)).toBe(true);

    store.release('active-session', lockId!);
    expect(existsSync(activeLock)).toBe(false);
    expect(readdirSync(locksDir)).toEqual([]);
  });
});
