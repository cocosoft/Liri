/**
 * Issue #631：任务运行中被暂停后不写回 nextRunAt
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-pause-during-run-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 5,
};

describe('运行中暂停', () => {
  it('执行中 pause 后落库保持 paused 且 nextRunAt 为空', async () => {
    const store = new CronJobStore(join(dir, `pause-${seq++}.db`));
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
      });
      const job = await service.create({
        name: 'pause-mid-run',
        prompt: 'p',
        expression: '0 9 * * *',
      });
      const scheduler = new CronScheduler(
        store,
        {
          executeJob: async () => {
            await service.pause(job.id, '用户暂停');
            return OK_RESULT;
          },
        },
        { enableLock: false }
      );
      try {
        const result = await scheduler.runJob(job);
        expect(result.success).toBe(true);
      } finally {
        scheduler.stop();
      }

      const loaded = await store.getJob(job.id);
      expect(loaded?.state).toBe('paused');
      expect(loaded?.nextRunAt).toBeUndefined();
      expect(loaded?.lastStatus).toBe('ok');
      expect(loaded?.pausedReason).toContain('用户暂停');
    } finally {
      await store.close();
    }
  });
});
