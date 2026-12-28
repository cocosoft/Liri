/**
 * Issue #875：同一任务同一毫秒多次入队不能主键冲突
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-delivery-id-'));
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

describe('DeliveryQueue 入队 ID 唯一性', () => {
  it('同任务同毫秒两次入队均成功且 ID 不同', async () => {
    const queue = new DeliveryQueue(join(dir, `unique-${seq++}.db`));
    const originalNow = Date.now;
    Date.now = () => 1700000000000;
    try {
      await queue.init();
      const job = makeJob('same-ms');
      const first = await queue.enqueue(job, OK_RESULT);
      const second = await queue.enqueue(job, OK_RESULT);
      expect(first).not.toBe(second);
      const entries = await queue.getEntriesByJobId(job.id);
      expect(entries.length).toBe(2);
    } finally {
      Date.now = originalNow;
      await queue.close();
    }
  });
});
