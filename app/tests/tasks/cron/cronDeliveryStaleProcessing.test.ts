/**
 * Issue #502：投递队列 stale processing 占位恢复
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-stale-processing-'));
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

describe('DeliveryQueue stale processing 恢复', () => {
  it('超时 processing 恢复为 pending 并递增 attempts，耗尽后转 failed', async () => {
    const queue = new DeliveryQueue(join(dir, `queue-${seq++}.db`), {
      defaultMaxAttempts: 2,
      processingStaleMs: 1000,
    });
    await queue.init();
    try {
      const entryId = await queue.enqueue(makeJob('stale'), OK_RESULT);
      await queue.markProcessing(entryId);

      const recovered = await queue.recoverStaleProcessing(Date.now() + 2000);
      expect(recovered).toBe(1);
      let entry = await queue.getEntry(entryId);
      expect(entry?.status).toBe('pending');
      expect(entry?.attempts).toBe(1);
      expect(entry?.lastError).toContain('processing timeout');

      await queue.markProcessing(entryId);
      expect(await queue.recoverStaleProcessing(Date.now() + 2000)).toBe(1);
      entry = await queue.getEntry(entryId);
      expect(entry?.status).toBe('failed');
      expect(entry?.attempts).toBe(2);
    } finally {
      await queue.close();
    }
  });
});
