/**
 * Issue #827：retryAllFailed 必须重置 attempts/last_error
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-retry-all-'));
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

describe('DeliveryQueue.retryAllFailed 重置重试预算', () => {
  it('全部重试后 attempts=0/lastError 清空，再失败一次仍可退避重试', async () => {
    const queue = new DeliveryQueue(join(dir, `retry-all-${seq++}.db`), {
      defaultMaxAttempts: 2,
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
    });
    await queue.init();
    try {
      const entryId = await queue.enqueue(makeJob('retry-all'), OK_RESULT);
      await queue.markFailed(entryId, 'first failure');
      await queue.markFailed(entryId, 'second failure');
      let entry = await queue.getEntry(entryId);
      expect(entry?.status).toBe('failed');
      expect(entry?.attempts).toBe(2);

      expect(await queue.retryAllFailed()).toBe(1);
      entry = await queue.getEntry(entryId);
      expect(entry?.status).toBe('pending');
      expect(entry?.attempts).toBe(0);
      expect(entry?.lastError).toBeUndefined();

      await queue.processNext(async () => false);
      entry = await queue.getEntry(entryId);
      expect(entry?.status).toBe('pending');
      expect(entry?.attempts).toBe(1);
      expect(entry?.lastError).toContain('投递处理器返回失败');
    } finally {
      await queue.close();
    }
  });
});
