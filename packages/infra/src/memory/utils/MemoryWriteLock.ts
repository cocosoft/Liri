/**
 * GitHub #579：跨进程记忆写锁（锁文件 + 超时/陈旧锁清理）。
 * 锁文件位于 `<memoryDir>/.memory-write.lock`，不进入 global/sessions。
 */
import { promises as fs } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import {
  MEMORY_WRITE_LOCK_DEFAULT_POLL_MS,
  MEMORY_WRITE_LOCK_DEFAULT_STALE_MS,
  MEMORY_WRITE_LOCK_DEFAULT_TIMEOUT_MS,
} from '../../constants/index.js';

export interface MemoryWriteLockOptions {
  /** 等待锁的超时（ms，默认 5000） */
  timeoutMs?: number;
  /** 轮询间隔（ms，默认 25） */
  pollMs?: number;
  /** 锁文件 mtime 超过该时长视为陈旧可抢占（ms，默认 30000） */
  staleMs?: number;
}

export interface MemoryWriteLockHandle {
  lockPath: string;
  release(): Promise<void>;
}

const LOCK_FILE_NAME = '.memory-write.lock';

/** GitHub #594：写锁竞争可观测指标 */
export interface MemoryWriteLockMetrics {
  acquisitions: number;
  immediateAcquisitions: number;
  contentions: number;
  waitTotalMs: number;
  staleReclaims: number;
  acquireFailures: number;
}

const emptyMetrics = (): MemoryWriteLockMetrics => ({
  acquisitions: 0,
  immediateAcquisitions: 0,
  contentions: 0,
  waitTotalMs: 0,
  staleReclaims: 0,
  acquireFailures: 0,
});

let metrics: MemoryWriteLockMetrics = emptyMetrics();

export function getMemoryWriteLockMetrics(): MemoryWriteLockMetrics {
  return { ...metrics };
}

export function resetMemoryWriteLockMetrics(): void {
  metrics = emptyMetrics();
}

export async function acquireMemoryWriteLock(
  memoryDir: string,
  options: MemoryWriteLockOptions = {}
): Promise<MemoryWriteLockHandle> {
  const timeoutMs = Math.max(
    0,
    options.timeoutMs ?? MEMORY_WRITE_LOCK_DEFAULT_TIMEOUT_MS
  );
  const pollMs = Math.max(
    1,
    options.pollMs ?? MEMORY_WRITE_LOCK_DEFAULT_POLL_MS
  );
  const staleMs = Math.max(
    1,
    options.staleMs ?? MEMORY_WRITE_LOCK_DEFAULT_STALE_MS
  );
  const lockPath = join(memoryDir, LOCK_FILE_NAME);
  await fs.mkdir(memoryDir, { recursive: true });

  const token = randomUUID();
  const startedAt = Date.now();
  let contended = false;
  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            token,
            acquiredAt: new Date().toISOString(),
          }),
          'utf8'
        );
      } finally {
        await handle.close();
      }
      metrics.acquisitions += 1;
      if (contended) {
        metrics.waitTotalMs += Date.now() - startedAt;
      } else {
        metrics.immediateAcquisitions += 1;
      }
      let released = false;
      // #2347：长持锁心跳续期，避免超过 staleMs 被其他进程抢占
      const heartbeatMs = Math.max(10, Math.floor(staleMs / 2));
      let heartbeatBusy = false;
      const heartbeat = setInterval(() => {
        if (released || heartbeatBusy) return;
        heartbeatBusy = true;
        void (async () => {
          try {
            const raw = await fs.readFile(lockPath, 'utf8');
            const parsed = JSON.parse(raw) as { token?: string };
            if (parsed.token !== token) {
              clearInterval(heartbeat);
              return;
            }
            const now = new Date();
            await fs.utimes(lockPath, now, now);
          } catch {
            // 锁已不存在：停止心跳
            clearInterval(heartbeat);
          } finally {
            heartbeatBusy = false;
          }
        })();
      }, heartbeatMs);
      heartbeat.unref?.();
      return {
        lockPath,
        async release(): Promise<void> {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          // #2347：先 rename 到唯一临时路径再校验 token，避免按路径误删并发新锁
          const releasePath = `${lockPath}.release-${process.pid}-${randomUUID()}`;
          try {
            await fs.rename(lockPath, releasePath);
          } catch {
            // 锁已不存在：视为已释放
            return;
          }
          try {
            const raw = await fs.readFile(releasePath, 'utf8');
            const parsed = JSON.parse(raw) as { token?: string };
            if (parsed.token === token) {
              await fs.rm(releasePath, { force: true });
            } else {
              // 移走的是并发新锁：尽力原样放回，不删除
              try {
                await fs.rename(releasePath, lockPath);
              } catch {
                await fs.rm(releasePath, { force: true });
              }
            }
          } catch {
            await fs.rm(releasePath, { force: true });
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (!contended) {
        contended = true;
        metrics.contentions += 1;
      }
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fs.rm(lockPath, { force: true });
          metrics.staleReclaims += 1;
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        metrics.acquireFailures += 1;
        throw new Error(`获取记忆写锁超时（${timeoutMs}ms）: ${lockPath}`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

export async function withMemoryWriteLock<T>(
  memoryDir: string,
  fn: () => Promise<T>,
  options?: MemoryWriteLockOptions
): Promise<T> {
  const lock = await acquireMemoryWriteLock(memoryDir, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
