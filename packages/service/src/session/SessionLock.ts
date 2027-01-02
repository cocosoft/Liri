import { promises as fs } from 'fs';
// C1（2026-10-09）：实例 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { join } from 'path';
import { tmpdir } from 'os';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('session:lock');

export interface LockOptions {
  lockDir?: string;
  timeout?: number;
  retryInterval?: number;
  staleThreshold?: number;
  /** 2026-12-25：租约 TTL（ms），持有期间自动续租；默认等于 staleThreshold */
  leaseTtlMs?: number;
  /** 自动续租间隔（ms）；默认 TTL / 3 */
  renewIntervalMs?: number;
}

interface LockFileData {
  holder: string;
  acquiredAt: number;
  /** 2026-12-25：租约到期时间戳；旧文件缺省按 acquiredAt + staleThreshold 推导 */
  expiresAt?: number;
}

interface HeldLock {
  holder: string;
  acquiredAt: number;
  expiresAt: number;
  renewTimer?: ReturnType<typeof setInterval>;
}

export interface LockAcquireResult {
  success: boolean;
  holder?: string;
  acquiredAt?: number;
}

const SESSION_LOCK_ACQUIRE_TIMEOUT_MS = 30000;
const DEFAULT_RETRY_INTERVAL = 100;
const DEFAULT_STALE_THRESHOLD = 60000;

export class SessionLock {
  private lockDir: string;
  private timeout: number;
  private retryInterval: number;
  private staleThreshold: number;
  private leaseTtlMs: number;
  private renewIntervalMs: number;
  private heldLocks: Map<string, HeldLock> = new Map();
  private readonly instanceId: string;

  constructor(options: LockOptions = {}) {
    this.lockDir = options.lockDir ?? join(tmpdir(), 'Liri', 'session_locks');
    this.timeout = options.timeout ?? SESSION_LOCK_ACQUIRE_TIMEOUT_MS;
    this.retryInterval = options.retryInterval ?? DEFAULT_RETRY_INTERVAL;
    this.staleThreshold = options.staleThreshold ?? DEFAULT_STALE_THRESHOLD;
    this.leaseTtlMs = options.leaseTtlMs ?? this.staleThreshold;
    this.renewIntervalMs =
      options.renewIntervalMs ?? Math.max(1, Math.floor(this.leaseTtlMs / 3));
    this.instanceId = `${process.pid}-${Date.now()}-${randomIdSuffix(6)}`;
  }

  async acquire(
    sessionId: string,
    customTimeout?: number,
    options?: { leaseTtlMs?: number }
  ): Promise<LockAcquireResult> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('SessionLock.acquire', {
      'session.id': sessionId,
    });

    try {
      const lockFile = this.getLockFilePath(sessionId);
      await this.ensureLockDir();

      const timeout = customTimeout ?? this.timeout;
      const startTime = Date.now();

      while (Date.now() - startTime < timeout) {
        try {
          const existing = await this.readLockFile(lockFile);
          if (existing) {
            if (this.isStale(existing)) {
              logger.warning(
                `Stale lock detected for session ${sessionId}, attempting to break`
              );
              await this.releaseStale(sessionId, existing);
              continue;
            }

            await this.sleep(this.retryInterval);
            continue;
          }
        } catch (err) {
          // @ignore-catch — 读取现有锁文件失败时按无锁继续尝试获取
        }

        const acquiredAt = Date.now();
        const leaseTtlMs = options?.leaseTtlMs ?? this.leaseTtlMs;
        const lockData: LockFileData = {
          holder: this.instanceId,
          acquiredAt,
          expiresAt: acquiredAt + leaseTtlMs,
        };

        try {
          const fileHandle = await fs.open(lockFile, 'wx');
          await fileHandle.writeFile(JSON.stringify(lockData), 'utf-8');
          await fileHandle.close();

          const held: HeldLock = {
            holder: this.instanceId,
            acquiredAt: lockData.acquiredAt,
            expiresAt: lockData.expiresAt ?? acquiredAt + this.staleThreshold,
          };
          if (leaseTtlMs > 0) {
            const timer = setInterval(
              () => {
                void this.renew(sessionId, leaseTtlMs).then((ok) => {
                  if (!ok) this.stopRenewTimer(sessionId);
                });
              },
              Math.max(
                1,
                Math.min(this.renewIntervalMs, Math.floor(leaseTtlMs / 3))
              )
            );
            timer.unref?.();
            held.renewTimer = timer;
          }
          this.heldLocks.set(sessionId, held);

          otel.endSpanSafe(span);
          return {
            success: true,
            holder: this.instanceId,
            acquiredAt: lockData.acquiredAt,
          };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EEXIST' || code === 'EWOULDBLOCK') {
            await this.sleep(this.retryInterval);
            continue;
          }
          throw err;
        }
      }

      const currentHolder = await this.getCurrentHolder(sessionId);
      otel.endSpanSafe(span);
      return { success: false, holder: currentHolder ?? undefined };
    } catch (e) {
      otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
      otel.endSpanSafe(span, SpanStatusCode.ERROR);
      await handleError(e, {
        module: 'session:lock',
        action: 'acquire',
        context: { sessionId },
        rethrow: true,
      });
      throw e;
    }
  }

  async release(sessionId: string): Promise<boolean> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('SessionLock.release', {
      'session.id': sessionId,
    });

    try {
      const held = this.heldLocks.get(sessionId);
      if (!held) {
        otel.endSpanSafe(span);
        return false;
      }

      if (held.holder !== this.instanceId) {
        logger.warning(
          `Cannot release lock for session ${sessionId}: not the holder`
        );
        otel.endSpanSafe(span);
        return false;
      }

      const lockFile = this.getLockFilePath(sessionId);
      this.stopRenewTimer(sessionId);
      try {
        // P1-fix（H5）：compare-and-delete —— 删除前校验锁文件仍属于本实例。
        // 若锁已被其他进程判 stale 强拆（releaseStale）并重建（新持有者），
        // 原持有者直接 unlink 会误删新锁，导致双持有者并发写。
        const current = await this.readLockFile(lockFile);
        if (current && current.holder === this.instanceId) {
          await fs.unlink(lockFile);
        }
      } catch (err) {
        // @ignore-catch — 释放时锁文件已被删除或清理竞争，忽略 unlink 失败
      }

      this.heldLocks.delete(sessionId);
      otel.endSpanSafe(span);
      return true;
    } catch (e) {
      otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
      otel.endSpanSafe(span, SpanStatusCode.ERROR);
      await handleError(e, {
        module: 'session:lock',
        action: 'release',
        context: { sessionId },
        rethrow: true,
      });
      throw e;
    }
  }

  async isLocked(sessionId: string): Promise<boolean> {
    const lockFile = this.getLockFilePath(sessionId);
    try {
      const data = await this.readLockFile(lockFile);
      // H4 修复：纯查询，不产生 unlink 写副作用。stale 锁文件仍视为被占用，
      // 清理权归 acquire 独占（acquire 循环内置 stale 清理）。
      return data !== null;
    } catch (err) {
      // @ignore-catch — 锁文件读取失败时按未锁定返回 false
      return false;
    }
  }

  async getCurrentHolder(sessionId: string): Promise<string | null> {
    const lockFile = this.getLockFilePath(sessionId);
    try {
      const data = await this.readLockFile(lockFile);
      // H4 修复：纯查询 holder，不触发 stale 清理（清理权归 acquire 独占）。
      return data ? data.holder : null;
    } catch (err) {
      // @ignore-catch — 锁文件读取失败时按无持有者返回 null
      return null;
    }
  }

  async releaseAll(): Promise<void> {
    const keys = Array.from(this.heldLocks.keys());
    await Promise.all(keys.map((id) => this.release(id)));
  }

  /**
   * 续约锁（P1-28 修复）：长事务（compact 大会话/批量迁移）持锁超过
   * staleThreshold 会被其他进程判为 stale 并强拆，导致双持有者并发写。
   * 持有者应在长事务中定期调用本方法刷新锁时间戳。
   * @param sessionId 会话 ID
   * @returns 续约是否成功（非持有者/未持有返回 false）
   */
  async renew(sessionId: string, leaseTtlMs?: number): Promise<boolean> {
    const held = this.heldLocks.get(sessionId);
    if (!held || held.holder !== this.instanceId) {
      return false;
    }

    const now = Date.now();
    const ttl = leaseTtlMs ?? this.leaseTtlMs;
    const lockData: LockFileData = {
      holder: this.instanceId,
      acquiredAt: now,
      expiresAt: now + ttl,
    };
    const lockFile = this.getLockFilePath(sessionId);
    try {
      // P1-fix（H5）：续约前校验锁文件仍属于本实例，防止过期持有者覆盖
      // 新持有者已重建的锁（与 release 的 compare-and-delete 对称）。
      const current = await this.readLockFile(lockFile);
      if (!current || current.holder !== this.instanceId) {
        logger.warning(
          'Session lock renew skipped: lock no longer owned by this instance',
          {
            sessionId,
            fileHolder: current?.holder,
          }
        );
        this.stopRenewTimer(sessionId);
        this.heldLocks.delete(sessionId);
        return false;
      }
      await fs.writeFile(lockFile, JSON.stringify(lockData), 'utf-8');
      held.acquiredAt = now;
      held.expiresAt = now + ttl;
      this.heldLocks.set(sessionId, held);
      logger.debug('Session lock renewed', { sessionId });
      return true;
    } catch (err) {
      // 锁文件被并发删除（已被 releaseStale 强拆）时续约失败，通知持有者
      logger.warning('Session lock renew failed', {
        sessionId,
        error: String(err),
      });
      this.stopRenewTimer(sessionId);
      this.heldLocks.delete(sessionId);
      return false;
    }
  }

  private stopRenewTimer(sessionId: string): void {
    const held = this.heldLocks.get(sessionId);
    if (held?.renewTimer) {
      clearInterval(held.renewTimer);
      held.renewTimer = undefined;
    }
  }

  private getLockFilePath(sessionId: string): string {
    // P1-28 修复：sessionId 若来自外部输入（HTTP :id 参数）且含 `..\` 可路径穿越
    // 写到任意目录。白名单校验：仅允许字母数字、点、横线、下划线。
    if (!/^[\w.-]+$/.test(sessionId)) {
      throw new Error(`Invalid sessionId for lock: ${sessionId}`);
    }
    return join(this.lockDir, `${sessionId}.lock`);
  }

  private async ensureLockDir(): Promise<void> {
    try {
      await fs.mkdir(this.lockDir, { recursive: true });
    } catch (err) {
      // @ignore-catch — 创建锁目录失败时忽略，由后续锁文件写入暴露错误
    }
  }

  private async readLockFile(lockFile: string): Promise<LockFileData | null> {
    try {
      const content = await fs.readFile(lockFile, 'utf-8');
      const parsed = JSON.parse(content) as Partial<LockFileData>;
      if (
        !parsed ||
        typeof parsed.holder !== 'string' ||
        typeof parsed.acquiredAt !== 'number' ||
        !Number.isFinite(parsed.acquiredAt)
      ) {
        return null;
      }
      return {
        holder: parsed.holder,
        acquiredAt: parsed.acquiredAt,
        ...(typeof parsed.expiresAt === 'number' &&
        Number.isFinite(parsed.expiresAt)
          ? { expiresAt: parsed.expiresAt }
          : {}),
      };
    } catch (err) {
      // @ignore-catch — 锁文件缺失/损坏/不可读时按无锁返回 null
      return null;
    }
  }

  private isStale(data: LockFileData): boolean {
    const expiresAt =
      typeof data.expiresAt === 'number'
        ? data.expiresAt
        : data.acquiredAt + this.staleThreshold;
    return Date.now() >= expiresAt;
  }

  /**
   * 强拆 stale 锁（compare-and-delete，H4 修复）：
   * 仅当锁文件当前内容与调用方读取的一致（holder + acquiredAt 未变）时才 unlink，
   * 防止并发双持有者场景下误删新持有者重建的锁。
   * 调用方必须是 acquire 循环（清理权独占）。
   */
  private async releaseStale(
    sessionId: string,
    expected: LockFileData
  ): Promise<void> {
    const lockFile = this.getLockFilePath(sessionId);
    try {
      const current = await this.readLockFile(lockFile);
      const sameLease =
        current &&
        current.holder === expected.holder &&
        current.acquiredAt === expected.acquiredAt &&
        (current.expiresAt ?? expected.expiresAt) === expected.expiresAt;
      if (sameLease) {
        await fs.unlink(lockFile);
        logger.warning(
          `Released stale lock for session ${sessionId} held by ${expected.holder}`
        );
      } else {
        logger.warning(
          `Stale lock for session ${sessionId} changed during release, skip`,
          { expected: expected.holder, actual: current?.holder }
        );
      }
    } catch (err) {
      // @ignore-catch — 清理过期锁时文件已被其他进程释放，忽略
    }

    if (this.heldLocks.get(sessionId)?.holder === expected.holder) {
      this.stopRenewTimer(sessionId);
      this.heldLocks.delete(sessionId);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
