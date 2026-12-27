/**
 * Issue #700：手动执行完成释放并发槽后应 wake 调度器
 */
import { describe, expect, it } from 'bun:test';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

describe('手动执行唤醒调度器', () => {
  it('runJobNow 完成释放并发槽后调用 wake', async () => {
    const job: CronJob = {
      id: `manual-wake-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      name: 'manual-wake',
      prompt: 'p',
      schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
      repeat: { times: null, completed: 0 },
      enabled: true,
      state: 'scheduled',
      createdAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: new Date(Date.now() + 60_000).toISOString(),
      deliver: 'local',
    };
    const overrides: Record<string, unknown> = {
      getJob: async () => job,
      findRunningJobs: async () => [],
      listEnabledJobs: async () => [],
      loadJobs: async () => [],
    };
    const store = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop in overrides) return overrides[prop];
          return async () => undefined;
        },
      }
    ) as unknown as CronJobStore;
    const scheduler = new CronScheduler(
      store,
      { executeJob: async () => OK_RESULT },
      {
        enableLock: false,
        minDeliveryIntervalMs: 0,
        newTargetMinDeliveryIntervalMs: 0,
      }
    );
    await scheduler.start();
    let wakeCalls = 0;
    scheduler.wake = () => {
      wakeCalls += 1;
    };
    try {
      const result = await scheduler.runJobNow(job.id);
      expect(result.success).toBe(true);
      expect(wakeCalls).toBeGreaterThanOrEqual(1);
    } finally {
      scheduler.stop();
    }
  });
});
