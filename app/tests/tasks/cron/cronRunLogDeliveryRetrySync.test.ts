/**
 * Issue #71：投递重试成功后回写运行日志 deliveryStatus
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { CronRunLog } from '@openliri/tasks/cron/CronRunLog';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-runlog-retry-sync-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 5,
};

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  const id = `job-retry-sync-${seq++}`;
  return {
    id,
    name: `任务 ${id}`,
    prompt: 'run',
    schedule: {
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      display: '每天 09:00',
    },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T09:00:00.000Z',
    deliver: 'local',
    ...overrides,
  };
}

function makeFakeStore(job: CronJob): CronJobStore {
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'getJob') {
          return async (id: string) => (id === job.id ? { ...job } : undefined);
        }
        return async () => undefined;
      },
    }
  ) as unknown as CronJobStore;
}

describe('CronRunLog deliveryStatus 重试同步', () => {
  it('首次投递失败入队，重试成功后运行日志同步为 ok 且清除 deliveryError', async () => {
    const queue = new DeliveryQueue(join(dir, `queue-${seq++}.db`), {
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
      defaultMaxAttempts: 2,
    });
    await queue.init();
    const runLog = new CronRunLog(join(dir, `runlog-${seq++}.db`));
    await runLog.init();
    const job = makeJob();
    let dispatchCalls = 0;
    const scheduler = new CronScheduler(
      makeFakeStore(job),
      {
        executeJob: async () => OK_RESULT,
        dispatchDelivery: async () => {
          dispatchCalls += 1;
          if (dispatchCalls === 1) throw new Error('first deliver failed');
        },
      },
      { enableLock: false, deliveryRetryIntervalMs: 5 },
      queue,
      runLog
    );

    try {
      const result = await scheduler.runJob(job);
      expect(result.success).toBe(true);

      let page = await runLog.queryPage({ jobId: job.id, limit: 10 });
      expect(page.entries[0]?.deliveryStatus).toBe('failed');
      expect(page.entries[0]?.deliveryError).toContain('first deliver failed');

      await new Promise((resolve) => setTimeout(resolve, 10));
      const processed = await scheduler.processDeliveries();
      expect(processed).toBe(1);
      expect(dispatchCalls).toBe(2);

      page = await runLog.queryPage({ jobId: job.id, limit: 10 });
      expect(page.entries[0]?.deliveryStatus).toBe('ok');
      expect(page.entries[0]?.deliveryError).toBeUndefined();
      const stats = await queue.getStats();
      expect(stats.completed).toBe(1);
    } finally {
      scheduler.stop();
      await queue.close();
      await runLog.close();
    }
  });

  it('重试仍失败时运行日志 deliveryError 更新为最新错误', async () => {
    const queue = new DeliveryQueue(join(dir, `queue-fail-${seq++}.db`), {
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
      defaultMaxAttempts: 3,
    });
    await queue.init();
    const runLog = new CronRunLog(join(dir, `runlog-fail-${seq++}.db`));
    await runLog.init();
    const job = makeJob();
    let dispatchCalls = 0;
    const scheduler = new CronScheduler(
      makeFakeStore(job),
      {
        executeJob: async () => OK_RESULT,
        dispatchDelivery: async () => {
          dispatchCalls += 1;
          if (dispatchCalls === 1) throw new Error('first deliver failed');
          throw new Error('second deliver failed');
        },
      },
      { enableLock: false, deliveryRetryIntervalMs: 5 },
      queue,
      runLog
    );

    try {
      await scheduler.runJob(job);
      let page = await runLog.queryPage({ jobId: job.id, limit: 10 });
      expect(page.entries[0]?.deliveryError).toContain('first deliver failed');

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await scheduler.processDeliveries()).toBe(1);
      expect(dispatchCalls).toBe(2);

      page = await runLog.queryPage({ jobId: job.id, limit: 10 });
      expect(page.entries[0]?.deliveryStatus).toBe('failed');
      expect(page.entries[0]?.deliveryError).toContain('second deliver failed');
      expect((await queue.getStats()).pending).toBe(1);
    } finally {
      scheduler.stop();
      await queue.close();
      await runLog.close();
    }
  });
});
