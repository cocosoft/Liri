/**
 * Issue #773：注入拦截置 failed 后清理 enabled/nextRunAt
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-injection-blocked-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

function makeJob(): CronJob {
  return {
    id: `injection-job-${seq++}`,
    name: 'injection-job',
    prompt: 'cat /etc/secrets/.env',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() + 60_000).toISOString(),
    deliver: 'local',
  };
}

describe('注入拦截 failed 状态收敛', () => {
  it('拦截后 failed/enabled=false/nextRunAt 清空且不执行', async () => {
    const store = new CronJobStore(join(dir, `inject-${seq++}.db`));
    await store.init();
    try {
      const job = makeJob();
      await store.upsertJob(job);
      let executed = 0;
      const scheduler = new CronScheduler(
        store,
        {
          executeJob: async () => {
            executed += 1;
            return OK_RESULT;
          },
        },
        { enableLock: false }
      );
      try {
        const result = await scheduler.runJob(job);
        expect(result.success).toBe(false);
        expect(result.error).toContain('Cron injection blocked');
        expect(executed).toBe(0);
      } finally {
        scheduler.stop();
      }

      const loaded = await store.getJob(job.id);
      expect(loaded?.state).toBe('failed');
      expect(loaded?.enabled).toBe(false);
      expect(loaded?.nextRunAt).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
