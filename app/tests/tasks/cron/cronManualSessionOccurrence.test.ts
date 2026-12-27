/**
 * Issue #994：手动执行 session 目标任务应使用本次手动时刻作为 occurrence/idempotency
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import {
  runCronSessionJob,
  type CronSessionDeliveryCore,
} from '@modules/tasks/cron/cronSessionRunner';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-manual-session-'));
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
    nextRunAt: '2030-01-01T00:00:00.000Z',
    deliver: 'local',
    target: { kind: 'session', sessionId: 'sess-1' },
  };
}

describe('手动执行 session 目标 occurrence', () => {
  it('幂等键与 inputId 使用本次手动执行时刻而非未来 nextRunAt', async () => {
    const store = new CronJobStore(join(dir, `manual-${seq++}.db`));
    await store.init();
    const manualTime = Date.parse('2026-01-01T12:00:00.000Z');
    const job = makeJob(`manual-session-${seq++}`);
    await store.upsertJob(job);
    const deliveredKeys: string[] = [];
    const deliveredIds: string[] = [];
    const core: CronSessionDeliveryCore = {
      getSession: async (sessionId) => ({ id: sessionId, status: 'active' }),
      createSession: async () => ({ id: 'created-session' }),
      deliverSessionMessage: async (_sessionId, input) => {
        deliveredKeys.push(input.idempotencyKey ?? '');
        deliveredIds.push(input.inputId);
        return { ok: true, delivery: 'queued' };
      },
    };
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async (execJob) =>
          runCronSessionJob(execJob, {
            core,
            now: () => manualTime,
          }),
      },
      { enableLock: false }
    );
    const originalNow = Date.now;
    Date.now = () => manualTime;
    try {
      const result = await scheduler.runJobNow(job.id);
      expect(result.success).toBe(true);
      const manualIso = new Date(manualTime).toISOString();
      expect(deliveredKeys).toEqual([`cron:${job.id}@${manualIso}`]);
      expect(deliveredIds).toEqual([`cron_${job.id}_${manualTime}`]);
    } finally {
      Date.now = originalNow;
      scheduler.stop();
      await store.close();
    }
  });
});
