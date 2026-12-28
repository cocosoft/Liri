/**
 * Cron 模块单元测试
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  spyOn,
} from 'bun:test';
import { getLogger } from '@openliri/infra/monitoring';
import { CronJobStore, CronStateConflictError } from './CronJobStore';
import { CronScheduler } from './CronScheduler';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
import type {
  CronJob,
  CronJobResult,
  SchedulerCallbacks,
  DeliveryQueueEntry,
} from './index';
import {
  CRON_JOB_STATE_TRANSITIONS,
  isTerminalCronState,
  isValidCronTransition,
  validateCronTransition,
} from './index';
import { existsSync, mkdirSync, rmSync, readdirSync } from 'fs';
import { join } from 'path';

const TEST_DB_DIR = join(import.meta.dir, '.test_cron_db');

function makeTestJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: overrides.id ?? 'test-job-001',
    name: overrides.name ?? '测试作业',
    prompt: overrides.prompt ?? '执行测试任务',
    schedule: overrides.schedule ?? {
      kind: 'interval',
      minutes: 30,
      display: '每 30 分钟',
    },
    repeat: overrides.repeat ?? { times: null, completed: 0 },
    enabled: overrides.enabled ?? true,
    state: overrides.state ?? 'scheduled',
    createdAt: overrides.createdAt ?? new Date().toISOString(),
    deliver: overrides.deliver ?? 'local',
    nextRunAt: overrides.nextRunAt,
    lastRunAt: overrides.lastRunAt,
    lastStatus: overrides.lastStatus,
    lastError: overrides.lastError,
    ...overrides,
  };
}

async function createStore(dbName: string): Promise<CronJobStore> {
  if (!existsSync(TEST_DB_DIR)) {
    mkdirSync(TEST_DB_DIR, { recursive: true });
  }
  const store = new CronJobStore(join(TEST_DB_DIR, dbName));
  await store.init();
  return store;
}

async function closeStore(store: CronJobStore | null): Promise<void> {
  if (store) {
    try {
      await store.close();
    } catch {
      /* ignore */
    }
  }
}

/** 清理测试数据库目录 */
function cleanTestDbDir(): void {
  if (existsSync(TEST_DB_DIR)) {
    const files = readdirSync(TEST_DB_DIR);
    for (const file of files) {
      if (file.endsWith('.db')) {
        rmSync(join(TEST_DB_DIR, file), { force: true });
      }
    }
  }
}

beforeAll(() => {
  cleanTestDbDir();
});

describe('CronJobStore', () => {
  let store: CronJobStore | null = null;

  afterEach(async () => {
    await closeStore(store);
  });

  it('应该成功初始化和关闭数据库', async () => {
    store = await createStore('init_test.db');
    expect(store).toBeDefined();
  });

  it('应该成功插入和读取作业', async () => {
    store = await createStore('crud_test.db');
    const job = makeTestJob({ id: 'insert-test' });
    await store.upsertJob(job);

    const loaded = await store.getJob('insert-test');
    expect(loaded).toBeDefined();
    expect(loaded!.id).toBe('insert-test');
    expect(loaded!.name).toBe('测试作业');
    expect(loaded!.enabled).toBe(true);
    expect(loaded!.state).toBe('scheduled');
  });

  it('应该正确存储和恢复 JSON 字段（schedule/origin）', async () => {
    store = await createStore('json_test.db');
    const job = makeTestJob({
      id: 'json-fields',
      schedule: { kind: 'cron', expr: '0 */2 * * *', display: '每 2 小时' },
      origin: { platform: 'slack', chatId: 'C12345', chatName: 'general' },
    });
    await store.upsertJob(job);

    const loaded = await store.getJob('json-fields');
    expect(loaded!.schedule.kind).toBe('cron');
    expect(loaded!.schedule.expr).toBe('0 */2 * * *');
    expect(loaded!.origin!.platform).toBe('slack');
    expect(loaded!.origin!.chatId).toBe('C12345');
  });

  it('应该能获取到期作业', async () => {
    store = await createStore('due_test.db');
    const pastJob = makeTestJob({
      id: 'past-due',
      nextRunAt: '2020-01-01T00:00:00.000Z',
    });
    const futureJob = makeTestJob({
      id: 'not-due',
      nextRunAt: '2099-12-31T00:00:00.000Z',
    });
    await store.upsertJob(pastJob);
    await store.upsertJob(futureJob);

    const due = await store.getDueJobs('2025-01-01T00:00:00.000Z');
    expect(due.length).toBe(1);
    expect(due[0].id).toBe('past-due');
  });

  it('应该能标记作业运行状态', async () => {
    store = await createStore('mark_test.db');
    const job = makeTestJob({ id: 'mark-run' });
    await store.upsertJob(job);

    await store.markJobRun('mark-run', true);
    const loaded = await store.getJob('mark-run');
    expect(loaded!.lastStatus).toBe('ok');
    expect(loaded!.lastRunAt).toBeDefined();
    expect(loaded!.lastError).toBeUndefined();
  });

  it('标记完成时应清空下次运行时间（避免过期作业反复被追赶）', async () => {
    store = await createStore('complete_clear_test.db');
    const job = makeTestJob({
      id: 'complete-clear',
      schedule: {
        kind: 'once',
        runAt: '2020-01-01T00:00:00.000Z',
        display: '一次性',
      },
      nextRunAt: '2020-01-01T00:00:00.000Z',
    });
    await store.upsertJob(job);

    await store.updateJobState('complete-clear', 'completed');
    const loaded = await store.getJob('complete-clear');
    expect(loaded!.state).toBe('completed');
    expect(loaded!.nextRunAt).toBeUndefined();
  });

  it('应该能记录运行错误', async () => {
    store = await createStore('fail_test.db');
    const job = makeTestJob({ id: 'mark-fail' });
    await store.upsertJob(job);

    await store.markJobRun('mark-fail', false, '执行超时', '投递失败');
    const loaded = await store.getJob('mark-fail');
    expect(loaded!.lastStatus).toBe('failed');
    expect(loaded!.lastError).toBe('执行超时');
    expect(loaded!.lastDeliveryError).toBe('投递失败');
  });

  it('应该能更新下次运行时间', async () => {
    store = await createStore('nextrun_test.db');
    const job = makeTestJob({ id: 'next-run' });
    await store.upsertJob(job);

    const future = '2026-06-15T10:00:00.000Z';
    await store.updateNextRun('next-run', future);
    const loaded = await store.getJob('next-run');
    expect(loaded!.nextRunAt).toBe(future);
  });

  it('应该能暂停和恢复作业', async () => {
    store = await createStore('pause_test.db');
    const job = makeTestJob({ id: 'pause-resume' });
    await store.upsertJob(job);

    await store.pauseJob('pause-resume', '维护中');
    let loaded = await store.getJob('pause-resume');
    expect(loaded!.state).toBe('paused');
    expect(loaded!.pausedReason).toBe('维护中');
    expect(loaded!.pausedAt).toBeDefined();

    const future = new Date(Date.now() + 3600000).toISOString();
    await store.resumeJob('pause-resume', future);
    loaded = await store.getJob('pause-resume');
    expect(loaded!.state).toBe('scheduled');
    expect(loaded!.nextRunAt).toBe(future);
    expect(loaded!.pausedAt).toBeUndefined();
  });

  it('应该能删除作业', async () => {
    store = await createStore('delete_test.db');
    const job = makeTestJob({ id: 'delete-me' });
    await store.upsertJob(job);
    await store.deleteJob('delete-me');
    const loaded = await store.getJob('delete-me');
    expect(loaded).toBeUndefined();
  });

  it('应该能按条件过滤作业', async () => {
    store = await createStore('filter_test.db');
    const job1 = makeTestJob({ id: 'f1', enabled: true, state: 'scheduled' });
    const job2 = makeTestJob({ id: 'f2', enabled: false, state: 'paused' });
    const job3 = makeTestJob({ id: 'f3', enabled: true, state: 'scheduled' });
    await store.upsertJob(job1);
    await store.upsertJob(job2);
    await store.upsertJob(job3);

    const enabled = await store.loadJobs({ enabled: true });
    expect(enabled.length).toBe(2);

    const paused = await store.loadJobs({ state: 'paused' });
    expect(paused.length).toBe(1);
    expect(paused[0].id).toBe('f2');
  });

  it('应该返回正确的统计信息', async () => {
    store = await createStore('stats_test.db');
    const jobs = [
      makeTestJob({ id: 's1', enabled: true, state: 'scheduled' }),
      makeTestJob({ id: 's2', enabled: true, state: 'scheduled' }),
      makeTestJob({ id: 's3', enabled: false, state: 'paused' }),
      makeTestJob({ id: 's4', enabled: true, state: 'completed' }),
    ];
    for (const j of jobs) await store.upsertJob(j);

    const stats = await store.getStats();
    expect(stats.total).toBe(4);
    expect(stats.enabled).toBe(3);
    expect(stats.paused).toBe(1);
    expect(stats.completed).toBe(1);
  });
});

describe('CronScheduler', () => {
  let store: CronJobStore | null = null;
  let scheduler: CronScheduler | null = null;
  let executedJobs: string[] = [];
  let deliveredJobs: string[] = [];

  const createExecutor = (): SchedulerCallbacks => ({
    executeJob: async (job: CronJob): Promise<CronJobResult> => {
      executedJobs.push(job.id);
      return {
        success: true,
        output: `输出: ${job.name}`,
        finalResponse: `最终: ${job.name}`,
        durationMs: 100,
      };
    },
    dispatchDelivery: async (job: CronJob) => {
      deliveredJobs.push(job.id);
    },
  });

  afterEach(async () => {
    if (scheduler) {
      scheduler.stop();
      scheduler = null;
    }
    await closeStore(store);
    store = null;
    executedJobs = [];
    deliveredJobs = [];
  });

  it('应该正确初始化和停止', async () => {
    store = await createStore('sched_lifecycle.db');
    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
    });
    expect(scheduler.isRunning()).toBe(false);

    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);

    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });

  // P2-1（2026-11-04）取证：真机窗口 91 710 条 `一次性作业已过期，标记完成`，同一 jobId 重复 365 次
  // ⇒ 根因是"已完成的一次性作业仍残留 next_run_at"，每次**启动**追赶时被重新标记并刷日志
  //（开发期热重载 = 频繁重启）。修复：完成时清空 next_run_at + 追赶跳过终止态（含自愈残留）。
  it('已完成的过期一次性作业 ⇒ 启动追赶不再重复标记（并自愈残留 next_run_at）', async () => {
    store = await createStore('sched_terminal_stale.db');
    // 直接造出"终止态 + 残留 next_run_at"的历史行
    await store.upsertJob(
      makeTestJob({
        id: 'stale-completed-once',
        state: 'completed',
        schedule: {
          kind: 'once',
          runAt: '2020-01-01T00:00:00.000Z',
          display: '一次性',
        },
        nextRunAt: '2020-01-01T00:00:00.000Z',
      })
    );

    const infoSpy = spyOn(getLogger('tasks:cron:scheduler'), 'info');
    try {
      scheduler = new CronScheduler(store, createExecutor(), {
        checkIntervalMs: 60000,
        enableLock: false,
      });
      await scheduler.start();

      const marks = (infoSpy.mock.calls as unknown[][]).filter(
        (c) => c[0] === '[CronScheduler] 一次性作业已过期，标记完成'
      );
      expect(marks.length).toBe(0);
      // 自愈：残留的 next_run_at 被清空，避免下次启动再走一遍
      expect(
        (await store.getJob('stale-completed-once'))?.nextRunAt
      ).toBeUndefined();
    } finally {
      infoSpy.mockRestore();
      scheduler.stop();
    }
  });

  it('tick 应该获取并执行到期作业', async () => {
    store = await createStore('sched_tick.db');
    const job = makeTestJob({
      id: 'tick-test',
      nextRunAt: '2020-01-01T00:00:00.000Z',
    });
    await store.upsertJob(job);

    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
      jobTimeoutMs: 5000,
    });
    scheduler.start();

    const fired = await scheduler.tick();
    expect(fired).toBe(1);
    await scheduler.waitForAllJobs();

    expect(executedJobs).toContain('tick-test');
    expect(deliveredJobs).toContain('tick-test');

    const loaded = await store.getJob('tick-test');
    expect(loaded!.lastStatus).toBe('ok');
    expect(loaded!.lastRunAt).toBeDefined();
  });

  it('tick 应该跳过未来到期的作业', async () => {
    store = await createStore('sched_future.db');
    const job = makeTestJob({
      id: 'future-job',
      nextRunAt: '2099-12-31T00:00:00.000Z',
    });
    await store.upsertJob(job);

    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
    });
    scheduler.start();

    const fired = await scheduler.tick();
    expect(fired).toBe(0);
    expect(executedJobs).not.toContain('future-job');
  });

  it('达到重复次数上限后应标记完成', async () => {
    store = await createStore('sched_repeat.db');
    const job = makeTestJob({
      id: 'repeat-limit',
      nextRunAt: '2020-01-01T00:00:00.000Z',
      repeat: { times: 1, completed: 0 },
    });
    await store.upsertJob(job);

    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
      jobTimeoutMs: 5000,
    });
    scheduler.start();

    await scheduler.tick();
    await scheduler.waitForAllJobs();

    const loaded = await store.getJob('repeat-limit');
    expect(loaded!.state).toBe('completed');
  });

  it('启动追赶时应跳过已完成作业并清理残留的下次运行时间', async () => {
    store = await createStore('sched_completed_catchup.db');
    const job = makeTestJob({
      id: 'done-once',
      state: 'completed',
      schedule: {
        kind: 'once',
        runAt: '2020-01-01T00:00:00.000Z',
        display: '一次性',
      },
      nextRunAt: '2020-01-01T00:00:00.000Z',
    });
    await store.upsertJob(job);

    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
    });
    await scheduler.start();

    const loaded = await store.getJob('done-once');
    expect(loaded!.state).toBe('completed');
    expect(loaded!.nextRunAt).toBeUndefined();
    expect(executedJobs).not.toContain('done-once');
  });

  it('tick 在调度器停止时应返回 0', async () => {
    store = await createStore('sched_stopped.db');
    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
    });
    scheduler.start();
    scheduler.stop();

    const result = await scheduler.tick();
    expect(result).toBe(0);
  });

  it('应该正确 report 调度器状态', async () => {
    store = await createStore('sched_status.db');
    scheduler = new CronScheduler(store, createExecutor(), {
      checkIntervalMs: 60000,
      enableLock: false,
    });

    const statusBefore = scheduler.getStatus();
    expect(statusBefore.running).toBe(false);
    expect(statusBefore.activeJobs).toBe(0);
    expect(statusBefore.uptimeMs).toBe(0);

    scheduler.start();
    const statusAfter = scheduler.getStatus();
    expect(statusAfter.running).toBe(true);
    expect(statusAfter.uptimeMs).toBeGreaterThanOrEqual(0);
  });

  it('作业执行失败时应记录错误', async () => {
    store = await createStore('sched_fail.db');
    const failExecutor: SchedulerCallbacks = {
      executeJob: async (): Promise<CronJobResult> => {
        throw new Error('模拟执行异常');
      },
    };

    const job = makeTestJob({
      id: 'exec-fail',
      nextRunAt: '2020-01-01T00:00:00.000Z',
    });
    await store.upsertJob(job);

    scheduler = new CronScheduler(store, failExecutor, {
      checkIntervalMs: 60000,
      enableLock: false,
      jobTimeoutMs: 5000,
    });
    scheduler.start();

    await scheduler.tick();
    await scheduler.waitForAllJobs();

    const loaded = await store.getJob('exec-fail');
    expect(loaded!.lastStatus).toBe('failed');
    expect(loaded!.lastError).toBe('模拟执行异常');
  });
});

describe('CronScheduler - Cron 表达式解析', () => {
  let store: CronJobStore | null = null;
  let scheduler: CronScheduler | null = null;

  afterEach(async () => {
    if (scheduler) {
      scheduler.stop();
      scheduler = null;
    }
    await closeStore(store);
    store = null;
  });

  it('interval 调度应计算正确的下次运行时间', async () => {
    store = await createStore('cron_interval.db');
    const dummyExecutor: SchedulerCallbacks = {
      executeJob: async () => ({
        success: true,
        output: '',
        finalResponse: '',
        durationMs: 0,
      }),
    };
    scheduler = new CronScheduler(store, dummyExecutor, {
      enableLock: false,
      checkIntervalMs: 60000,
    });

    const job = makeTestJob({
      schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    });

    const computeNext = (scheduler as any).computeNextRun.bind(scheduler);
    const next = computeNext(job);
    expect(next).not.toBeNull();
    if (next) {
      const diff = new Date(next).getTime() - Date.now();
      expect(diff).toBeGreaterThan(25 * 60 * 1000);
      expect(diff).toBeLessThan(35 * 60 * 1000);
    }
  });

  it('一次性作业应返回 null', async () => {
    store = await createStore('cron_once.db');
    const dummyExecutor: SchedulerCallbacks = {
      executeJob: async () => ({
        success: true,
        output: '',
        finalResponse: '',
        durationMs: 0,
      }),
    };
    scheduler = new CronScheduler(store, dummyExecutor, {
      enableLock: false,
      checkIntervalMs: 60000,
    });

    const job = makeTestJob({
      schedule: {
        kind: 'once',
        runAt: '2026-06-01T00:00:00.000Z',
        display: '一次性',
      },
    });

    const computeNext = (scheduler as any).computeNextRun.bind(scheduler);
    const next = computeNext(job);
    expect(next).toBeNull();
  });
});
