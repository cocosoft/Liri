/**
 * Issue #681：Scheduler start 期间 stop 后不得继续启动定时器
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

describe('调度器 start/stop 竞态', () => {
  it('start 挂起期间 stop 后不再启动主定时器', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const overrides: Record<string, unknown> = {
      findRunningJobs: async () => {
        await gate;
        return [];
      },
      listEnabledJobs: async () => [],
      loadJobs: async () => [],
      getStats: async () => ({
        total: 0,
        paused: 0,
        completed: 0,
        failed: 0,
      }),
      updateJobState: async () => undefined,
      updateNextRun: async () => undefined,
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
      { enableLock: false }
    );

    const startPromise = scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    scheduler.stop();
    release();
    await startPromise;

    const status = scheduler.getStatus();
    expect(status.running).toBe(false);
    expect(status.nextWakeAt).toBeUndefined();
  });
});
