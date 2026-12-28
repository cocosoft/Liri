/**
 * Issue #577：任务 lastDeliveryError 生命周期（手动写入 / 重试成功清空）
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-delivery-error-lifecycle-'));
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

function makeJob(): CronJob {
  const id = `job-delivery-error-${seq++}`;
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: {
      kind: 'interval',
      minutes: 30,
      anchorAt: Date.now() - 60_000,
      display: '每 30 分钟',
    },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T00:00:00.000Z',
    deliver: 'local',
  };
}

describe('任务 lastDeliveryError 生命周期', () => {
  it('自动投递失败后重试成功会清空 lastDeliveryError', async () => {
    const store = new CronJobStore(join(dir, `auto-${seq++}.db`));
    await store.init();
    const queue = new DeliveryQueue(join(dir, `queue-${seq++}.db`), {
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
      defaultMaxAttempts: 2,
    });
    await queue.init();
    const job = makeJob();
    await store.upsertJob(job);
    let dispatchCalls = 0;
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async () => OK_RESULT,
        dispatchDelivery: async () => {
          dispatchCalls += 1;
          if (dispatchCalls === 1) throw new Error('first delivery failed');
        },
      },
      { enableLock: false, deliveryRetryIntervalMs: 5 },
      queue
    );
    try {
      await scheduler.runJob(job);
      expect((await store.getJob(job.id))?.lastDeliveryError).toContain(
        'first delivery failed'
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await scheduler.processDeliveries()).toBe(1);
      expect(dispatchCalls).toBe(2);
      expect((await store.getJob(job.id))?.lastDeliveryError).toBeUndefined();
    } finally {
      scheduler.stop();
      await queue.close();
      await store.close();
    }
  });

  it('手动执行投递失败会写入 lastDeliveryError', async () => {
    const store = new CronJobStore(join(dir, `manual-${seq++}.db`));
    await store.init();
    const job = makeJob();
    await store.upsertJob(job);
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async () => OK_RESULT,
        dispatchDelivery: async () => {
          throw new Error('manual delivery failed');
        },
      },
      { enableLock: false }
    );
    try {
      const result = await scheduler.runJobNow(job.id);
      expect(result.success).toBe(true);
      expect((await store.getJob(job.id))?.lastDeliveryError).toContain(
        'manual delivery failed'
      );
    } finally {
      scheduler.stop();
      await store.close();
    }
  });
});
