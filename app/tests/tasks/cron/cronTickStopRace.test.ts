/**
 * Issue #710：stop 期间进行中的 tick 不得启动到期作业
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
    id: 'tick-stop-job',
    name: 'tick-stop-job',
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
    deliver: 'local',
  };
}

describe('调度器 tick/stop 竞态', () => {
  it('tick 挂起期间 stop 后不再启动作业', async () => {
    const job = makeJob();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let executed = 0;
    const overrides: Record<string, unknown> = {
      getDueJobs: async () => {
        await gate;
        return [job];
      },
      findRunningJobs: async () => [],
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
      {
        executeJob: async () => {
          executed += 1;
          return OK_RESULT;
        },
      },
      { enableLock: false }
    );
    await scheduler.start();
    try {
      const tickPromise = scheduler.tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      scheduler.stop();
      release();
      const launched = await tickPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(launched).toBe(0);
      expect(executed).toBe(0);
    } finally {
      scheduler.stop();
    }
  });
});
