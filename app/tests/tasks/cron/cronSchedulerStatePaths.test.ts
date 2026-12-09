// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CronScheduler 状态路径回归（2026-12-09 修复项）
 *
 * 覆盖：
 * - P0-1：`markJobRunning` 抛错后并发计数/in-flight 必须释放，且下一次执行不被误挡；
 * - P0-2：`paused` + 过期 `next_run_at` 不得进入执行（只清理残留时间）；
 * - P1-3：启动追赶受 `maxParallelJobs` 约束。
 *
 * 使用 Proxy 假 store（只记录调用），不触真实 SQLite。
 */
import { describe, expect, it } from 'bun:test';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

interface StoreCall {
  method: string;
  args: unknown[];
}

function makeFakeStore(overrides: Record<string, unknown> = {}): {
  store: CronJobStore;
  calls: StoreCall[];
} {
  const calls: StoreCall[] = [];
  const store = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop in overrides) return overrides[prop];
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return Promise.resolve(undefined);
        };
      },
    }
  ) as unknown as CronJobStore;
  return { store, calls };
}

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job-1',
    name: '测试作业',
    skills: [],
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: new Date().toISOString(),
    deliver: 'none',
    ...overrides,
  };
}

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

const PAST = '2020-01-01T00:00:00.000Z';

describe('CronScheduler 状态路径', () => {
  it('markJobRunning 抛错后释放计数，下一次执行不被 in-flight 误挡', async () => {
    let attempts = 0;
    const { store } = makeFakeStore({
      markJobRunning: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('state conflict');
      },
      getJob: async () => makeJob(),
    });
    const scheduler = new CronScheduler(
      store,
      { executeJob: async () => OK_RESULT },
      { enableLock: false }
    );

    await expect(scheduler.runJob(makeJob())).rejects.toThrow('state conflict');
    expect(scheduler.getStatus().activeJobs).toBe(0);

    const result = await scheduler.runJob(makeJob());
    expect(result.success).toBe(true);
    expect(scheduler.getStatus().activeJobs).toBe(0);
  });

  it('paused + 过期 next_run_at ⇒ 不执行，只清理残留时间', async () => {
    const paused = makeJob({
      id: 'paused-expired',
      state: 'paused',
      nextRunAt: PAST,
    });
    const { store, calls } = makeFakeStore({
      findRunningJobs: async () => [],
      listEnabledJobs: async () => [paused],
    });
    const executed: string[] = [];
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async (job) => {
          executed.push(job.id);
          return OK_RESULT;
        },
      },
      { enableLock: false }
    );

    await scheduler.start();
    await scheduler.waitForAllJobs();
    scheduler.stop();

    expect(executed).toEqual([]);
    expect(
      calls.some(
        (call) =>
          call.method === 'updateNextRun' &&
          call.args[0] === 'paused-expired' &&
          call.args[1] === null
      )
    ).toBe(true);
  });

  it('启动追赶受 maxParallelJobs 约束', async () => {
    const jobs = Array.from({ length: 5 }, (_, index) =>
      makeJob({ id: `miss-${index}`, nextRunAt: PAST })
    );
    const { store } = makeFakeStore({
      findRunningJobs: async () => [],
      listEnabledJobs: async () => jobs,
      getJob: async (jobId: string) => jobs.find((job) => job.id === jobId),
    });
    const executed: string[] = [];
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async (job) => {
          executed.push(job.id);
          return OK_RESULT;
        },
      },
      { enableLock: false, maxParallelJobs: 2 }
    );

    await scheduler.start();
    await scheduler.waitForAllJobs();
    scheduler.stop();

    expect(executed.length).toBe(2);
  });
});
