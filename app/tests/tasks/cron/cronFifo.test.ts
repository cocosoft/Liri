/**
 * CronService 管理写 FIFO（Phase 1 / Task 1-3）
 *
 * 两个 service 实例并发更新同一任务：进程内管理写队列保证后一个读到的
 * 是前一个已提交的结果（不丢更新）；跨进程仍由 expectedUpdatedAt/CAS 兜底。
 */
import { describe, expect, it } from 'bun:test';
import { CronService } from '@modules/tasks/cron/CronService';
import type { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

function baseJob(): CronJob {
  return {
    id: 'job-fifo',
    name: '原始名称',
    prompt: 'p',
    skills: [],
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
    nextRunAt: '2099-01-01T09:00:00.000Z',
    updatedAt: 1,
    deliver: 'local',
    target: { kind: 'new' },
  };
}

describe('CronService 管理写 FIFO', () => {
  it('并发编辑不同字段不丢失（后一个写基于前一个提交结果）', async () => {
    let current: CronJob = baseJob();
    let upsertCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstStartedGate = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const store = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'getJob') {
            return async (id: string) =>
              id === current.id ? { ...current } : undefined;
          }
          if (prop === 'upsertJob') {
            return async (job: CronJob) => {
              upsertCalls += 1;
              if (upsertCalls === 1) {
                firstStarted();
                await firstGate;
              }
              current = { ...job };
            };
          }
          return async () => undefined;
        },
      }
    ) as unknown as CronJobStore;
    const serviceA = new CronService(store, {
      now: () => 10,
      wake: () => {},
    });
    const serviceB = new CronService(store, {
      now: () => 20,
      wake: () => {},
    });

    const updateA = serviceA.update('job-fifo', { name: '重命名后' });
    await firstStartedGate;
    const updateB = serviceB.update('job-fifo', { silent: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    releaseFirst();
    await Promise.all([updateA, updateB]);

    expect(upsertCalls).toBe(2);
    expect(current.name).toBe('重命名后');
    expect(current.silent).toBe(true);
  });
});
