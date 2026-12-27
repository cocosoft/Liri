/**
 * Issue #603：中断恢复 computeNextRun 为空时收敛 completed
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

function makeJob(): CronJob {
  return {
    id: 'stale-running-terminal',
    name: 'stale-running-terminal',
    prompt: 'p',
    schedule: {
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      display: '每天 09:00',
    },
    repeat: { times: 1, completed: 1 },
    enabled: true,
    state: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
    deliver: 'local',
  };
}

describe('中断恢复终态收敛', () => {
  it('computeNextRun 为空时恢复为 completed，不更新 nextRunAt', async () => {
    const job = makeJob();
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const overrides: Record<string, unknown> = {
      findRunningJobs: async () => [job],
      atomicRecoverJob: async () => true,
      listEnabledJobs: async () => [],
      loadJobs: async () => [],
      getStats: async () => ({
        total: 0,
        paused: 0,
        completed: 0,
        failed: 0,
      }),
    };
    const store = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop in overrides) return overrides[prop];
          return async (...args: unknown[]) => {
            calls.push({ method: prop, args });
            return undefined;
          };
        },
      }
    ) as unknown as CronJobStore;
    const scheduler = new CronScheduler(
      store,
      { executeJob: async () => OK_RESULT },
      { enableLock: false }
    );
    try {
      await scheduler.start();
    } finally {
      scheduler.stop();
    }

    expect(
      calls.some(
        (call) =>
          call.method === 'updateJobState' &&
          call.args[0] === job.id &&
          call.args[1] === 'completed'
      )
    ).toBe(true);
    expect(calls.some((call) => call.method === 'updateNextRun')).toBe(false);
  });
});
