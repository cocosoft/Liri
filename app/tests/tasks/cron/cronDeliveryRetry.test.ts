/**
 * Cron 投递重试自动驱动 + 状态 totalJobs（Phase 0 / Task 0-2）
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { DeliveryQueue } from '@modules/tasks/cron/DeliveryQueue';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-retry-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'retry-job',
    name: '投递重试',
    skills: [],
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: new Date().toISOString(),
    nextRunAt: '2099-01-01T00:00:00.000Z',
    deliver: 'local',
    ...overrides,
  };
}

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

function makeStore(jobs: CronJob[], target?: CronJob): CronJobStore {
  const methods: Record<string, unknown> = {
    findRunningJobs: async () => [],
    listEnabledJobs: async () => jobs,
    loadJobs: async () => jobs,
    getJob: async () => target ?? jobs[0],
    updateHeartbeat: async () => {},
    markJobRun: async () => {},
    getDueJobs: async () => [],
  };
  return new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop in methods) return methods[prop];
        return async () => undefined;
      },
    }
  ) as unknown as CronJobStore;
}

describe('Cron 投递重试与调度器状态（Task 0-2）', () => {
  it('失败入队的投递由调度器自动重试并最终完成', async () => {
    const queue = new DeliveryQueue(join(dir, 'retry.db'), {
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
      defaultMaxAttempts: 2,
    });
    await queue.init();
    const job = makeJob();
    let delivered = 0;
    const scheduler = new CronScheduler(
      makeStore([job]),
      {
        executeJob: async () => OK_RESULT,
        dispatchDelivery: async () => {
          delivered += 1;
        },
      },
      { enableLock: false, deliveryRetryIntervalMs: 5 },
      queue
    );

    await queue.enqueue(job, OK_RESULT, 'initial failure');
    await scheduler.start();
    for (let i = 0; i < 80 && delivered === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(delivered).toBe(1);
    const stats = await queue.getStats();
    expect(stats.completed).toBe(1);
    await scheduler.tick();
    let schedulerStatus = scheduler.getStatus() as unknown as {
      queuedJobs?: number;
      deliveryQueue?: { completed?: number; total?: number };
    };
    for (
      let i = 0;
      i < 20 && schedulerStatus.deliveryQueue?.completed !== 1;
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      schedulerStatus = scheduler.getStatus() as unknown as {
        queuedJobs?: number;
        deliveryQueue?: { completed?: number; total?: number };
      };
    }
    expect(schedulerStatus.queuedJobs).toBe(0);
    expect(schedulerStatus.deliveryQueue?.completed).toBe(1);
    expect(schedulerStatus.deliveryQueue?.total).toBe(1);

    scheduler.stop();
    await queue.close();
  });

  it('getStatus 返回真实 totalJobs（不是恒 0）', async () => {
    const jobs = [
      makeJob({ id: 'j1' }),
      makeJob({
        id: 'j2',
        state: 'paused',
        enabled: false,
        nextRunAt: undefined,
      }),
    ];
    const scheduler = new CronScheduler(
      makeStore(jobs),
      { executeJob: async () => OK_RESULT },
      { enableLock: false }
    );
    await scheduler.start();
    const status = scheduler.getStatus() as unknown as {
      totalJobs: number;
      pausedJobs?: number;
      completedJobs?: number;
      failedJobs?: number;
      nextWakeAt?: number;
    };
    expect(status.totalJobs).toBe(2);
    expect(status.pausedJobs).toBe(1);
    expect(status.completedJobs).toBe(0);
    expect(status.failedJobs).toBe(0);
    expect(typeof status.nextWakeAt).toBe('number');
    scheduler.stop();
  });
});
