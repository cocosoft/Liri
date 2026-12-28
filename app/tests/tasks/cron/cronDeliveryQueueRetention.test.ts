/**
 * Issue #386：投递队列 finished 记录保留期清理
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-delivery-retention-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeJob(id: string): CronJob {
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    deliver: 'local',
  };
}

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

describe('DeliveryQueue finished 保留期清理', () => {
  it('清理超过保留期的 completed/failed，保留 pending 与保留期内记录', async () => {
    const queue = new DeliveryQueue(join(dir, `queue-${seq++}.db`), {
      defaultMaxAttempts: 1,
      finishedRetentionMs: 1000,
    });
    await queue.init();
    try {
      const completedId = await queue.enqueue(makeJob('done'), OK_RESULT);
      await queue.markCompleted(completedId);

      const failedId = await queue.enqueue(
        makeJob('failed'),
        OK_RESULT,
        'first failure'
      );
      await queue.markFailed(failedId, 'final failure');

      await queue.enqueue(makeJob('pending'), OK_RESULT);

      const deleted = await queue.pruneFinished(Date.now() + 2000);
      expect(deleted).toBe(2);
      expect(await queue.getStats()).toMatchObject({
        pending: 1,
        processing: 0,
        completed: 0,
        failed: 0,
        total: 1,
      });

      const recentId = await queue.enqueue(makeJob('recent'), OK_RESULT);
      await queue.markCompleted(recentId);
      expect(await queue.pruneFinished(Date.now())).toBe(0);
      expect((await queue.getStats()).completed).toBe(1);
    } finally {
      await queue.close();
    }
  });
});
