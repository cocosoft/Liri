/**
 * Phase 1 / Task 1-2：引导式规则 daily / weekly / monthly + 最小投递间隔（Task 1-3 部分）
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronService } from '@modules/tasks/cron/CronService';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobStore as StoreType } from '@modules/tasks/cron/CronJobStore';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-guided-'));
let seq = 0;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z'); // Thursday

async function makeService() {
  const store = new CronJobStore(join(dir, `guided-${seq++}.db`));
  await store.init();
  const service = new CronService(store, { now: () => NOW, wake: () => {} });
  return { store, service };
}

describe('引导式规则（daily / weekly / monthly）', () => {
  it('daily：HH:MM + 时区 → 每天下一次运行', async () => {
    const { store, service } = await makeService();
    try {
      const job = await service.create({
        name: 'daily',
        prompt: 'p',
        scheduleMode: 'daily',
        time: '09:30',
        timezone: 'UTC',
      });
      expect(job.schedule.kind).toBe('cron');
      expect(job.schedule.expr).toBe('30 9 * * *');
      expect(job.schedule.tz).toBe('UTC');
      expect(job.nextRunAt).toBe('2026-01-01T09:30:00.000Z');
    } finally {
      await store.close();
    }
  });

  it('weekly：ISO 周一到周五 + 时间 → 工作日 cron', async () => {
    const { store, service } = await makeService();
    try {
      const job = await service.create({
        name: 'weekly',
        prompt: 'p',
        scheduleMode: 'weekly',
        time: '08:00',
        weekdays: [1, 2, 3, 4, 5],
        timezone: 'UTC',
      });
      expect(job.schedule.kind).toBe('cron');
      expect(job.schedule.expr).toBe('0 8 * * 1,2,3,4,5');
      expect(job.nextRunAt).toBe('2026-01-01T08:00:00.000Z');
    } finally {
      await store.close();
    }
  });

  it('weekly：周日 7 规范为 0', async () => {
    const { store, service } = await makeService();
    try {
      const job = await service.create({
        name: 'sunday',
        prompt: 'p',
        scheduleMode: 'weekly',
        time: '10:00',
        weekdays: [7],
        timezone: 'UTC',
      });
      expect(job.schedule.expr).toBe('0 10 * * 0');
    } finally {
      await store.close();
    }
  });

  it('monthly：31 日使用 L（无该日期的月份在月末运行）', async () => {
    const { store, service } = await makeService();
    try {
      const job = await service.create({
        name: 'monthly-31',
        prompt: 'p',
        scheduleMode: 'monthly',
        time: '09:00',
        dayOfMonth: 31,
        timezone: 'UTC',
      });
      expect(job.schedule.kind).toBe('cron');
      expect(job.schedule.expr).toBe('0 9 L * *');
      // 2026-02 无 31 日 ⇒ 2 月最后一天 2026-02-28（UTC 09:00）
      const loaded = await store.getJob(job.id);
      expect(loaded?.nextRunAt).toBeDefined();
    } finally {
      await store.close();
    }
  });

  it('非法时间/星期/日期拒绝', async () => {
    const { store, service } = await makeService();
    try {
      await expect(
        service.create({
          name: 'bad-time',
          prompt: 'p',
          scheduleMode: 'daily',
          time: '25:99',
        })
      ).rejects.toThrow();
      await expect(
        service.create({
          name: 'bad-weekday',
          prompt: 'p',
          scheduleMode: 'weekly',
          time: '09:00',
          weekdays: [0],
        })
      ).rejects.toThrow();
      await expect(
        service.create({
          name: 'bad-dom',
          prompt: 'p',
          scheduleMode: 'monthly',
          time: '09:00',
          dayOfMonth: 32,
        })
      ).rejects.toThrow();
    } finally {
      await store.close();
    }
  });
});

describe('最小投递间隔（manual runNow）', () => {
  function makeStore(job: CronJob): StoreType {
    return new Proxy(
      {},
      {
        get(_t, prop: string) {
          if (prop === 'getJob') return async () => job;
          if (prop === 'loadJobs') return async () => [job];
          if (prop === 'listEnabledJobs') return async () => [];
          if (prop === 'findRunningJobs') return async () => [];
          if (prop === 'markJobRun') return async () => {};
          return async () => undefined;
        },
      }
    ) as unknown as StoreType;
  }

  const OK: CronJobResult = {
    success: true,
    output: 'ok',
    finalResponse: 'ok',
    durationMs: 1,
  };

  function makeJob(lastRunAt?: string): CronJob {
    return {
      id: 'manual-job',
      name: '手动间隔',
      prompt: 'p',
      skills: [],
      schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
      repeat: { times: null, completed: 0 },
      enabled: true,
      state: 'scheduled',
      createdAt: new Date().toISOString(),
      deliver: 'local',
      ...(lastRunAt ? { lastRunAt } : {}),
    };
  }

  it('上次运行不足 60s ⇒ runJobNow 拒绝', async () => {
    const job = makeJob(new Date(Date.now() - 10_000).toISOString());
    let executed = 0;
    const scheduler = new CronScheduler(
      makeStore(job),
      {
        executeJob: async () => {
          executed += 1;
          return OK;
        },
      },
      { enableLock: false, minDeliveryIntervalMs: 60_000 }
    );

    const result = await scheduler.runJobNow(job.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain('间隔');
    expect(executed).toBe(0);
  });

  it('上次运行超过 60s ⇒ runJobNow 正常执行', async () => {
    const job = makeJob(new Date(Date.now() - 120_000).toISOString());
    let executed = 0;
    const scheduler = new CronScheduler(
      makeStore(job),
      {
        executeJob: async () => {
          executed += 1;
          return OK;
        },
      },
      { enableLock: false, minDeliveryIntervalMs: 60_000 }
    );

    const result = await scheduler.runJobNow(job.id);
    expect(result.success).toBe(true);
    expect(executed).toBe(1);
  });
});
