/**
 * Issue #428：运行日志 nextRunAtMs 使用落库后的下次运行时间
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { CronRunLog } from '@openliri/tasks/cron/CronRunLog';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-next-run-log-'));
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

function makeFakeStore(job: CronJob): CronJobStore {
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'getJob') {
          return async (id: string) => (id === job.id ? { ...job } : undefined);
        }
        return async () => undefined;
      },
    }
  ) as unknown as CronJobStore;
}

async function makeRunLog(): Promise<CronRunLog> {
  const runLog = new CronRunLog(join(dir, `runlog-${seq++}.db`));
  await runLog.init();
  return runLog;
}

describe('运行日志 nextRunAtMs', () => {
  it('周期任务成功推进后记录新 nextRunAt 而非旧计划时间', async () => {
    const anchorAt = Date.now() - 60_000;
    const expectedNext = anchorAt + 30 * 60_000;
    const job: CronJob = {
      id: `job-interval-${seq++}`,
      name: 'interval',
      prompt: 'p',
      schedule: {
        kind: 'interval',
        minutes: 30,
        anchorAt,
        display: '每 30 分钟',
      },
      repeat: { times: null, completed: 0 },
      enabled: true,
      state: 'scheduled',
      createdAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: '2030-01-01T00:00:00.000Z',
      deliver: 'local',
    };
    const runLog = await makeRunLog();
    try {
      const scheduler = new CronScheduler(
        makeFakeStore(job),
        { executeJob: async () => OK_RESULT },
        { enableLock: false },
        undefined,
        runLog
      );
      await scheduler.runJob(job);
      const page = await runLog.queryPage({ jobId: job.id, limit: 1 });
      const entry = page.entries[0];
      expect(entry?.nextRunAtMs).toBe(expectedNext);
      expect(entry?.nextRunAtMs).not.toBe(Date.parse(job.nextRunAt!));
    } finally {
      await runLog.close();
    }
  });

  it('once 任务完成后日志不再记录过期 nextRunAtMs', async () => {
    const runAt = new Date(Date.now() + 60_000).toISOString();
    const job: CronJob = {
      id: `job-once-${seq++}`,
      name: 'once',
      prompt: 'p',
      schedule: { kind: 'once', runAt, display: runAt },
      repeat: { times: 1, completed: 0 },
      enabled: true,
      state: 'scheduled',
      createdAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: runAt,
      deliver: 'local',
    };
    const runLog = await makeRunLog();
    try {
      const scheduler = new CronScheduler(
        makeFakeStore(job),
        { executeJob: async () => OK_RESULT },
        { enableLock: false },
        undefined,
        runLog
      );
      await scheduler.runJob(job);
      const page = await runLog.queryPage({ jobId: job.id, limit: 1 });
      expect(page.entries[0]?.nextRunAtMs).toBeUndefined();
    } finally {
      await runLog.close();
    }
  });
});
