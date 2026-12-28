/**
 * Issue #893：enableLock 获取失败不得启动，stop 不得误释放他人锁
 */
import { describe, expect, it } from 'bun:test';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJobResult } from '@modules/tasks/cron/types';

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

function makeStore(): CronJobStore {
  const overrides: Record<string, unknown> = {
    findRunningJobs: async () => [],
    listEnabledJobs: async () => [],
    loadJobs: async () => [],
  };
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop in overrides) return overrides[prop];
        return async () => undefined;
      },
    }
  ) as unknown as CronJobStore;
}

describe('CronScheduler 实例锁', () => {
  it('长驻超过 30s 后第二实例仍不能获取实例锁', async () => {
    const lockIdentity = `lock-ttl-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const s1 = new CronScheduler(
      makeStore(),
      { executeJob: async () => OK_RESULT },
      { enableLock: true, lockIdentity }
    );
    const s2 = new CronScheduler(
      makeStore(),
      { executeJob: async () => OK_RESULT },
      { enableLock: true, lockIdentity }
    );
    await s1.start();
    const realNow = Date.now;
    const base = realNow();
    Date.now = () => base + 31_000;
    try {
      await s2.start();
      expect(s2.getStatus().running).toBe(false);
      expect(s2.getStatus().nextWakeAt).toBeUndefined();
    } finally {
      Date.now = realNow;
      s2.stop();
      s1.stop();
    }
  });

  it('锁被占用时 start 不启动，stop 不误释放他人锁', async () => {
    const lockIdentity = `lock-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const s1 = new CronScheduler(
      makeStore(),
      { executeJob: async () => OK_RESULT },
      { enableLock: true, lockIdentity }
    );
    const s2 = new CronScheduler(
      makeStore(),
      { executeJob: async () => OK_RESULT },
      { enableLock: true, lockIdentity }
    );
    const s3 = new CronScheduler(
      makeStore(),
      { executeJob: async () => OK_RESULT },
      { enableLock: true, lockIdentity }
    );
    await s1.start();
    try {
      await s2.start();
      expect(s2.getStatus().running).toBe(false);
      expect(s2.getStatus().nextWakeAt).toBeUndefined();

      s2.stop();
      await s3.start();
      expect(s3.getStatus().running).toBe(false);
      expect(s3.getStatus().nextWakeAt).toBeUndefined();
    } finally {
      s3.stop();
      s2.stop();
      s1.stop();
    }
  });
});
