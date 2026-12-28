/**
 * Issue #858：任务恢复成功后应重置告警冷却
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { CronAlertService } from '@openliri/tasks/cron/CronAlertService';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-alert-cooldown-'));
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
const FAIL_RESULT: CronJobResult = {
  success: false,
  output: '',
  finalResponse: '',
  error: 'boom',
  durationMs: 1,
};

function makeJob(): CronJob {
  return {
    id: `alert-cooldown-${seq++}`,
    name: 'alert-cooldown',
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T00:00:00.000Z',
    deliver: 'local',
  };
}

describe('告警冷却随成功恢复重置', () => {
  it('成功后再次连续失败可在冷却期内重新告警', async () => {
    const store = new CronJobStore(join(dir, `alert-${seq++}.db`));
    await store.init();
    try {
      const job = makeJob();
      await store.upsertJob(job);
      let alerts = 0;
      const alertService = new CronAlertService(
        () => {
          alerts += 1;
        },
        { after: 2, cooldownMs: 60 * 60_000 }
      );
      let succeed = false;
      const scheduler = new CronScheduler(
        store,
        {
          executeJob: async () => (succeed ? OK_RESULT : FAIL_RESULT),
        },
        { enableLock: false },
        undefined,
        undefined,
        alertService
      );
      try {
        await scheduler.runJob(job);
        await scheduler.runJob(job);
        expect(alerts).toBe(1);

        succeed = true;
        await scheduler.runJob(job);
        succeed = false;
        await scheduler.runJob(job);
        await scheduler.runJob(job);
        expect(alerts).toBe(2);
      } finally {
        scheduler.stop();
      }
    } finally {
      await store.close();
    }
  });
});
