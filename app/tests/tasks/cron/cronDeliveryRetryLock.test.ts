/**
 * Issue #73：投递重试队列跨进程互斥
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { DeliveryQueue } from '@modules/tasks/cron/DeliveryQueue';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-delivery-lock-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 5,
};

function makeStore(): CronJobStore {
  return new Proxy(
    {},
    {
      get() {
        return async () => undefined;
      },
    }
  ) as unknown as CronJobStore;
}

function makeScheduler(
  queue: DeliveryQueue
): CronScheduler {
  return new CronScheduler(
    makeStore(),
    { executeJob: async () => OK_RESULT },
    { enableLock: false },
    queue
  );
}

describe('投递重试队列跨进程互斥', () => {
  it('同队列并发 processDeliveries 仅一个实例进入处理', async () => {
    const dbPath = join(dir, 'shared-delivery.db');
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let processNextCalls = 0;
    const queue = {
      getDbPath: () => dbPath,
      processNext: async () => {
        processNextCalls += 1;
        if (processNextCalls === 1) {
          firstStarted();
          await gate;
        }
        return 1;
      },
    } as unknown as DeliveryQueue;

    const schedulerA = makeScheduler(queue);
    const schedulerB = makeScheduler(queue);

    const first = schedulerA.processDeliveries();
    await started;
    const second = await schedulerB.processDeliveries();

    expect(second).toBe(0);
    expect(processNextCalls).toBe(1);

    releaseFirst();
    expect(await first).toBe(1);
  });
});
