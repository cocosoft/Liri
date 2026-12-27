/**
 * Issue #1099：stop 期间进行中的 recoverInterruptedJobs 不得改写任务
 */
import { describe, expect, it } from 'bun:test';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

function makeStaleJob(): CronJob {
  return {
    id: 'recover-stop-job',
    name: 'recover-stop-job',
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() - 120_000).toISOString(),
    deliver: 'local',
  };
}

describe('调度器 recovery/stop 竞态', () => {
  it('findRunningJobs 挂起期间 stop 后不执行恢复写入', async () => {
    const job = makeStaleJob();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let recoveredCalls = 0;
    let nextRunCalls = 0;
    let stateCalls = 0;
    const overrides: Record<string, unknown> = {
      findRunningJobs: async () => {
        await gate;
        return [job];
      },
      atomicRecoverJob: async () => {
        recoveredCalls += 1;
        return true;
      },
      updateNextRun: async () => {
        nextRunCalls += 1;
      },
      updateJobState: async () => {
        stateCalls += 1;
      },
      listEnabledJobs: async () => [],
      loadJobs: async () => [],
    };
    const store = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop in overrides) return overrides[prop];
          return async () => undefined;
        },
      }
    ) as unknown as CronJobStore;
    const scheduler = new CronScheduler(
      store,
      { executeJob: async () => OK_RESULT },
      { enableLock: false }
    );
    const startPromise = scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    scheduler.stop();
    release();
    await startPromise;

    expect(recoveredCalls).toBe(0);
    expect(nextRunCalls).toBe(0);
    expect(stateCalls).toBe(0);
  });
});
