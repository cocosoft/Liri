/**
 * Issue #735：catchUp 进行中 stop 后不得启动遗漏作业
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

function makeMissedJob(): CronJob {
  return {
    id: 'catchup-stop-job',
    name: 'catchup-stop-job',
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    deliver: 'local',
  };
}

describe('调度器 catchUp/stop 竞态', () => {
  it('listEnabledJobs 挂起期间 stop 后不启动遗漏作业', async () => {
    const job = makeMissedJob();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let executed = 0;
    const overrides: Record<string, unknown> = {
      findRunningJobs: async () => [],
      listEnabledJobs: async () => {
        await gate;
        return [job];
      },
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
      {
        executeJob: async () => {
          executed += 1;
          return OK_RESULT;
        },
      },
      { enableLock: false }
    );

    const startPromise = scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    scheduler.stop();
    release();
    await startPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(executed).toBe(0);
    expect(scheduler.getStatus().running).toBe(false);
  });
});
