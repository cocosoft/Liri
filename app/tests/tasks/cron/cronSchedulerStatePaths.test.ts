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
import { describe, expect, it, spyOn } from 'bun:test';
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

  it('重启追赶按 nextRunAt 最早优先，不被晚到期任务插队', async () => {
    const jobs = [
      makeJob({ id: 'miss-late', nextRunAt: '2020-01-01T02:00:00.000Z' }),
      makeJob({ id: 'miss-early', nextRunAt: '2020-01-01T00:00:00.000Z' }),
      makeJob({ id: 'miss-mid', nextRunAt: '2020-01-01T01:00:00.000Z' }),
    ];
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
      { enableLock: false, maxParallelJobs: 1 }
    );

    await scheduler.start();
    await scheduler.waitForAllJobs();
    scheduler.stop();

    expect(executed[0]).toBe('miss-early');
  });

  it('tick 超容量到期任务记录 deferred 指标并保留待续跑', async () => {
    const jobs = Array.from({ length: 5 }, (_, index) =>
      makeJob({ id: `due-${index}`, nextRunAt: PAST })
    );
    const { store } = makeFakeStore({
      findRunningJobs: async () => [],
      listEnabledJobs: async () => [],
      getDueJobs: async () => jobs,
      getJob: async (jobId: string) => jobs.find((job) => job.id === jobId),
    });
    let executed = 0;
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async () => {
          executed += 1;
          return OK_RESULT;
        },
      },
      { enableLock: false, maxParallelJobs: 2, checkIntervalMs: 60_000 }
    );

    await scheduler.start();
    await scheduler.tick();
    await scheduler.waitForAllJobs();
    scheduler.stop();

    expect(executed).toBe(2);
    expect(scheduler.getStatus().tickDeferred).toBe(3);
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
    expect(scheduler.getStatus().catchUpSkipped).toBe(3);
  });

  it('T7：结果落库期间再次触发 ⇒ in-flight 挡住，不重复执行', async () => {
    let markJobRunCalled = false;
    let releaseMarkJobRun!: () => void;
    const markJobRunGate = new Promise<void>((resolve) => {
      releaseMarkJobRun = resolve;
    });
    let executed = 0;
    const job = makeJob({ id: 'persist-window' });

    const { store } = makeFakeStore({
      markJobRunning: async () => {},
      getJob: async () => job,
      markJobRun: () => {
        markJobRunCalled = true;
        return markJobRunGate;
      },
    });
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

    const first = scheduler.runJob(job);
    for (let i = 0; i < 50 && !markJobRunCalled; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(markJobRunCalled).toBe(true);
    expect(executed).toBe(1);

    // 执行已完成、仍处于 persistRunOutcome 的 DB 往返窗口：不得再次进入执行
    const second = await scheduler.runJob(job);
    expect(second.durationMs).toBe(0);
    expect(executed).toBe(1);

    releaseMarkJobRun();
    await first;
    expect(executed).toBe(1);
    expect(scheduler.getStatus().activeJobs).toBe(0);
  });

  it('T9：成功/失败/超时三条路径都清理作业超时 timer', async () => {
    const timeoutMs = 4321;
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');
    const { store } = makeFakeStore({
      markJobRunning: async () => {},
      getJob: async () => makeJob(),
    });

    try {
      const ok = new CronScheduler(
        store,
        { executeJob: async () => OK_RESULT },
        { enableLock: false, jobTimeoutMs: timeoutMs }
      );
      await ok.runJob(makeJob());

      const failed = new CronScheduler(
        store,
        {
          executeJob: async () => {
            throw new Error('boom');
          },
        },
        { enableLock: false, jobTimeoutMs: timeoutMs }
      );
      await failed.runJob(makeJob());

      const hanging = new CronScheduler(
        store,
        {
          executeJob: () => new Promise<CronJobResult>(() => {}),
        },
        { enableLock: false, jobTimeoutMs: 10 }
      );
      const timedOut = await hanging.runJob(makeJob());
      expect(timedOut.success).toBe(false);

      const results = setTimeoutSpy.mock.results as Array<{
        value: ReturnType<typeof setTimeout>;
      }>;
      const timeoutIds = results
        .map((result, index) => ({
          id: result.value,
          delay: (setTimeoutSpy.mock.calls[index] as unknown[])?.[1],
        }))
        .filter((entry) => entry.delay === timeoutMs || entry.delay === 10)
        .map((entry) => entry.id);
      expect(timeoutIds.length).toBeGreaterThanOrEqual(3);

      const cleared = clearTimeoutSpy.mock.calls.map((call) => call[0]);
      for (const id of timeoutIds) expect(cleared).toContain(id);
    } finally {
      clearTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });

  it('new 目标可超出 maxParallelJobs 并行，普通目标仍受上限约束', async () => {
    const due = new Date().toISOString();
    const normal = makeJob({ id: 'cap-normal', nextRunAt: due });
    const new1 = makeJob({
      id: 'new-1',
      target: { kind: 'new' },
      nextRunAt: due,
    });
    const new2 = makeJob({
      id: 'new-2',
      target: { kind: 'new' },
      nextRunAt: due,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const { store } = makeFakeStore({
      findRunningJobs: async () => [],
      listEnabledJobs: async () => [],
      getDueJobs: async () => [normal, new1, new2],
      getJob: async (jobId: string) =>
        [normal, new1, new2].find((job) => job.id === jobId),
    });
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async (job) => {
          started.push(job.id);
          await gate;
          return OK_RESULT;
        },
      },
      { enableLock: false, maxParallelJobs: 1 }
    );
    await scheduler.start();
    try {
      const launched = await scheduler.tick();
      expect(launched).toBe(3);
      for (let i = 0; i < 20 && started.length < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(started.sort()).toEqual(['cap-normal', 'new-1', 'new-2']);
    } finally {
      release();
      await scheduler.waitForAllJobs();
      scheduler.stop();
    }
  });
});
