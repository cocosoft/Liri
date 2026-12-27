/**
 * Issue #1203：tick 抛异常后主定时器仍应重调度（running 实例不永久停摆）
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

describe('CronScheduler tick 异常重调度', () => {
  it('tick reject 后 running 实例仍安排下次唤醒', async () => {
    const scheduler = new CronScheduler(
      makeStore(),
      { executeJob: async () => OK_RESULT },
      { enableLock: false }
    );
    await scheduler.start();
    scheduler.tick = async () => {
      throw new Error('tick boom');
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 1150));
      expect(typeof scheduler.getStatus().nextWakeAt).toBe('number');
    } finally {
      scheduler.stop();
    }
  });
});
