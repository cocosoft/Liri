/**
 * Phase 1 / Task 1-2 + 1-3：
 * - 固定间隔锚点：完成后下次运行对齐 anchorAt，不按完成时刻漂移；
 * - 唤醒时间：已被容量阻塞的过去 due 任务不得作为下次唤醒时间（避免 100ms 空转）。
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

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job-1',
    name: '锚点任务',
    skills: [],
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: new Date().toISOString(),
    deliver: 'local',
    ...overrides,
  };
}

function makeStore(
  jobs: CronJob[],
  extra: Record<string, unknown> = {}
): { store: CronJobStore; calls: Array<{ method: string; args: unknown[] }> } {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const methods: Record<string, unknown> = {
    findRunningJobs: async () => [],
    listEnabledJobs: async () =>
      jobs.filter((j) => j.enabled !== false && j.state === 'scheduled'),
    loadJobs: async () => jobs,
    getJob: async (id: string) => jobs.find((j) => j.id === id),
    ...extra,
  };
  const store = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop in methods) return methods[prop];
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return Promise.resolve(undefined);
        };
      },
    }
  ) as unknown as CronJobStore;
  return { store, calls };
}

describe('Cron 间隔锚点与唤醒时间（Task 1-2 / 1-3）', () => {
  it('固定间隔完成后，下次运行对齐 anchorAt 而不是 Date.now()+interval', async () => {
    const anchor = Date.now() - 45 * 60_000;
    const job = makeJob({
      schedule: {
        kind: 'interval',
        minutes: 30,
        anchorAt: anchor,
        display: '每 30 分钟',
      },
      nextRunAt: new Date(anchor + 30 * 60_000).toISOString(),
    });
    const { store, calls } = makeStore([job], {
      markJobRunning: async () => {},
      updateHeartbeat: async () => {},
      markJobRun: async () => {},
      getJob: async () => job,
      finishJobRun: async () => true,
    });
    const scheduler = new CronScheduler(
      store,
      { executeJob: async () => OK_RESULT },
      { enableLock: false }
    );

    await scheduler.runJob(job);

    const update = calls.find((c) => c.method === 'updateNextRun');
    expect(update).toBeDefined();
    const nextMs = Date.parse(String(update?.args[1]));
    const expected = anchor + 60 * 60_000;
    expect(Math.abs(nextMs - expected)).toBeLessThan(2000);
    // 不是“当前时间 + 30 分钟”的漂移值
    expect(Math.abs(nextMs - (Date.now() + 30 * 60_000))).toBeGreaterThan(
      5 * 60_000
    );
  });

  it('已阻塞的过去 due 任务不参与下次唤醒时间（取未来任务，而非过去时间）', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = Date.now() + 10 * 60_000;
    const jobs = [
      makeJob({ id: 'blocked-1', nextRunAt: past }),
      makeJob({ id: 'blocked-2', nextRunAt: past }),
      makeJob({
        id: 'future-1',
        nextRunAt: new Date(future).toISOString(),
      }),
    ];
    const { store } = makeStore(jobs);
    const scheduler = new CronScheduler(
      store,
      { executeJob: async () => OK_RESULT },
      { enableLock: false, maxParallelJobs: 1 }
    );

    const next = await (
      scheduler as unknown as {
        computeNextWakeTime(): Promise<number | undefined>;
      }
    ).computeNextWakeTime();

    expect(next).toBeDefined();
    expect(next!).toBeGreaterThanOrEqual(future - 1000);
    scheduler.stop();
  });
});
