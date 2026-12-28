/**
 * Issue #64：运行日志 deliveryStatus 回执口径
 *
 * 投递成功 ⇒ ok；投递失败 ⇒ failed + deliveryError；
 * 静默/未注入投递器/影子模式 ⇒ skipped；手动执行同口径。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { CronRunLog } from '@openliri/tasks/cron/CronRunLog';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-runlog-status-'));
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

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  const id = `job-${seq++}`;
  return {
    id,
    name: `任务 ${id}`,
    prompt: 'run',
    schedule: {
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      display: '每天 09:00',
    },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T09:00:00.000Z',
    deliver: 'local',
    ...overrides,
  };
}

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
  const runLog = new CronRunLog(join(dir, `run-${seq++}.db`));
  await runLog.init();
  return runLog;
}

async function latestEntry(runLog: CronRunLog, jobId: string) {
  const page = await runLog.queryPage({ jobId, limit: 1 });
  return page.entries[0];
}

describe('CronRunLog deliveryStatus 回执口径', () => {
  it('自动执行投递成功 ⇒ ok', async () => {
    const job = makeJob();
    const runLog = await makeRunLog();
    try {
      const scheduler = new CronScheduler(
        makeFakeStore(job),
        {
          executeJob: async () => OK_RESULT,
          dispatchDelivery: async () => {},
        },
        { enableLock: false },
        undefined,
        runLog
      );
      const result = await scheduler.runJob(job);
      expect(result.success).toBe(true);
      const entry = await latestEntry(runLog, job.id);
      expect(entry?.deliveryStatus).toBe('ok');
    } finally {
      await runLog.close();
    }
  });

  it('自动执行投递失败 ⇒ failed 且保留 deliveryError', async () => {
    const job = makeJob();
    const runLog = await makeRunLog();
    try {
      const scheduler = new CronScheduler(
        makeFakeStore(job),
        {
          executeJob: async () => OK_RESULT,
          dispatchDelivery: async () => {
            throw new Error('deliver failed');
          },
        },
        { enableLock: false },
        undefined,
        runLog
      );
      await scheduler.runJob(job);
      const entry = await latestEntry(runLog, job.id);
      expect(entry?.deliveryStatus).toBe('failed');
      expect(entry?.deliveryError).toContain('deliver failed');
    } finally {
      await runLog.close();
    }
  });

  it('静默任务不投递 ⇒ skipped', async () => {
    const job = makeJob({ silent: true });
    const runLog = await makeRunLog();
    let dispatchCalls = 0;
    try {
      const scheduler = new CronScheduler(
        makeFakeStore(job),
        {
          executeJob: async () => OK_RESULT,
          dispatchDelivery: async () => {
            dispatchCalls += 1;
          },
        },
        { enableLock: false },
        undefined,
        runLog
      );
      await scheduler.runJob(job);
      const entry = await latestEntry(runLog, job.id);
      expect(dispatchCalls).toBe(0);
      expect(entry?.deliveryStatus).toBe('skipped');
    } finally {
      await runLog.close();
    }
  });

  it('手动执行投递成功 ⇒ ok', async () => {
    const job = makeJob();
    const runLog = await makeRunLog();
    try {
      const scheduler = new CronScheduler(
        makeFakeStore(job),
        {
          executeJob: async () => OK_RESULT,
          dispatchDelivery: async () => {},
        },
        { enableLock: false },
        undefined,
        runLog
      );
      const result = await scheduler.runJobNow(job.id);
      expect(result.success).toBe(true);
      const entry = await latestEntry(runLog, job.id);
      expect(entry?.deliveryStatus).toBe('ok');
    } finally {
      await runLog.close();
    }
  });
});
