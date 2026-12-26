/**
 * CronService 统一管理面（Phase 0 / Task 0-1）
 *
 * 锁住四入口共享语义：
 * - 创建即校验 schedule，非法/无未来发生时点拒绝且不落库；
 * - `at` 是一次性 `once`（写入 runAt/nextRunAt/repeat.times=1），`every` 支持 hours/days 换算；
 * - 显式时区落库并参与下次运行计算；
 * - 更新 schedule 立即重算 nextRunAt 并唤醒；
 * - 暂停/恢复单一生命周期（state 与 enabled 同步），恢复按未来时点重算；
 * - runNow 不修改原计划（nextRunAt/state 保持不变）。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronService } from '@modules/tasks/cron/CronService';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-service-'));
let dbSeq = 0;
const opened: CronJobStore[] = [];
const NOW = Date.parse('2026-01-01T00:00:00.000Z');

afterEach(async () => {
  while (opened.length > 0) {
    const store = opened.pop();
    if (store) await store.close().catch(() => {});
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

async function makeService(
  now = NOW,
  timezone: string | null = 'UTC'
): Promise<{
  service: CronService;
  store: CronJobStore;
  wakes: () => number;
}> {
  const store = new CronJobStore(join(dir, `cron-${dbSeq++}.db`));
  opened.push(store);
  await store.init();
  let wakeCount = 0;
  const service = new CronService(store, {
    now: () => now,
    wake: () => {
      wakeCount += 1;
    },
    ...(timezone ? { timezone } : {}),
  });
  return { service, store, wakes: () => wakeCount };
}

describe('CronService（统一任务模型/状态/入口）', () => {
  it('非法 cron 表达式创建即拒绝，不落库', async () => {
    const { service, store } = await makeService();
    await expect(
      service.create({ name: 'bad', prompt: 'x', expression: 'not a cron' })
    ).rejects.toThrow();
    expect((await store.loadJobs()).length).toBe(0);
    await store.close();
  });

  it('scheduleMode=at 生成一次性 once，runAt/nextRunAt 指向下一次该时刻', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'at-once',
      prompt: 'run once',
      scheduleMode: 'at',
      atHour: '09',
      atMinute: '30',
    });

    expect(job.schedule.kind).toBe('once');
    expect(job.schedule.runAt).toBe('2026-01-01T09:30:00.000Z');
    expect(job.schedule.tz).toBe('UTC');
    expect(job.nextRunAt).toBe('2026-01-01T09:30:00.000Z');
    expect(job.repeat.times).toBe(1);
    expect(job.state).toBe('scheduled');
    await store.close();
  });

  it('未指定 timezone 时使用应用级 config.timezone（缺省 DEFAULT_TIMEZONE）', async () => {
    const { getConfigValue } = await import('@openliri/infra/config');
    const { DEFAULT_TIMEZONE } = await import('@openliri/infra/constants');
    const configured = getConfigValue<unknown>('timezone');
    const expected =
      typeof configured === 'string' && configured.trim()
        ? configured.trim()
        : DEFAULT_TIMEZONE;
    const { service, store } = await makeService(NOW, null);
    const job = await service.create({
      name: 'app-timezone',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    expect(job.schedule.tz).toBe(expected);
    await store.close();
  });

  it('executionMode=lightweight 显式持久化；更新 target 默认退出轻量模式', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'lightweight-job',
      prompt: 'hello',
      expression: '0 9 * * *',
      executionMode: 'lightweight',
    });
    expect(job.executionMode).toBe('lightweight');

    const updated = await service.update(job.id, {
      target: { kind: 'session', sessionId: 's1' },
    });
    expect(updated?.executionMode).toBeUndefined();

    await expect(
      service.create({
        name: 'bad-mode',
        prompt: 'p',
        expression: '0 9 * * *',
        executionMode: 'unknown',
      })
    ).rejects.toThrow();
    await store.close();
  });

  it('migrateTimezoneToApplication 迁移 cron/rrule 并重算，跳过 once/interval', async () => {
    const { getApplicationTimezone } =
      await import('@modules/tasks/cron/CronService');
    const appTimezone = getApplicationTimezone();
    const foreignTimezone = appTimezone === 'UTC' ? 'Asia/Shanghai' : 'UTC';
    const { service, store } = await makeService(NOW, null);
    const cronBase = await service.create({
      name: 'tz-cron',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    const cronJob = (await store.getJob(cronBase.id))!;
    await store.upsertJob({
      ...cronJob,
      schedule: { ...cronJob.schedule, tz: foreignTimezone },
    });
    const onceBase = await service.create({
      name: 'tz-once',
      prompt: 'p',
      scheduleMode: 'at',
      atDate: '2099-01-02',
      atHour: '09',
      atMinute: '30',
    });
    const onceJob = (await store.getJob(onceBase.id))!;
    await store.upsertJob({
      ...onceJob,
      schedule: { ...onceJob.schedule, tz: foreignTimezone },
    });

    const migrated = await service.migrateTimezoneToApplication();
    expect(migrated).toBe(1);
    const migratedCron = await store.getJob(cronJob.id);
    expect(migratedCron?.schedule.tz).toBe(appTimezone);
    expect(migratedCron?.nextRunAt).toBeDefined();
    expect((await store.getJob(onceJob.id))?.schedule.tz).toBe(foreignTimezone);
    await store.close();
  });

  it('scheduleMode=at 支持 atDate + atSecond 并按应用时区换算', async () => {
    const { service, store } = await makeService(NOW, 'Asia/Shanghai');
    const job = await service.create({
      name: 'at-date-second',
      prompt: 'run once at date',
      scheduleMode: 'at',
      atDate: '2026-01-02',
      atHour: '09',
      atMinute: '30',
      atSecond: '45',
    });

    expect(job.schedule.kind).toBe('once');
    expect(job.schedule.runAt).toBe('2026-01-02T01:30:45.000Z');
    expect(job.nextRunAt).toBe('2026-01-02T01:30:45.000Z');
    expect(job.schedule.display).toContain('2026-01-02');
    await store.close();
  });

  it('scheduleMode=at 显式日期过去或非法时拒绝且不落库', async () => {
    const { service, store } = await makeService();
    await expect(
      service.create({
        name: 'at-past',
        prompt: 'p',
        scheduleMode: 'at',
        atDate: '2025-12-31',
        atHour: '09',
        atMinute: '00',
      })
    ).rejects.toThrow();
    await expect(
      service.create({
        name: 'at-invalid-date',
        prompt: 'p',
        scheduleMode: 'at',
        atDate: '2026-02-31',
        atHour: '09',
        atMinute: '00',
      })
    ).rejects.toThrow();
    expect((await store.loadJobs()).length).toBe(0);
    await store.close();
  });

  it('once 更新 atSecond 时保留原 atDate/atHour/atMinute', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'at-update-second',
      prompt: 'p',
      scheduleMode: 'at',
      atDate: '2026-01-02',
      atHour: '09',
      atMinute: '30',
      atSecond: '45',
    });
    const updated = await service.update(job.id, { atSecond: '10' });
    expect(updated?.schedule.runAt).toBe('2026-01-02T09:30:10.000Z');
    expect(updated?.nextRunAt).toBe('2026-01-02T09:30:10.000Z');
    await store.close();
  });

  it('scheduleMode=every 按 unit 换算分钟并写 anchorAt', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'every-hours',
      prompt: 'p',
      scheduleMode: 'every',
      everyValue: 2,
      everyUnit: 'hours',
    });

    expect(job.schedule.kind).toBe('interval');
    expect(job.schedule.minutes).toBe(120);
    expect(job.schedule.anchorAt).toBe(NOW);
    expect(job.nextRunAt).toBe('2026-01-01T02:00:00.000Z');
    await store.close();
  });

  it('expression="every 30m"（未传 scheduleMode）也归一为 interval', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'every-expr',
      prompt: 'p',
      expression: 'every 30m',
    });

    expect(job.schedule.kind).toBe('interval');
    expect(job.schedule.minutes).toBe(30);
    await store.close();
  });

  it('任务级 timezone 入参已移除：显式传入被忽略，始终使用应用时区', async () => {
    const { service, store } = await makeService(NOW, 'UTC');
    const job = await service.create({
      name: 'utc-cron',
      prompt: 'p',
      expression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
    } as never);
    expect(job.schedule.tz).toBe('UTC');
    expect(job.nextRunAt).toBe('2026-01-01T09:00:00.000Z');

    const ignored = await service.create({
      name: 'ignored-tz',
      prompt: 'p',
      expression: '0 9 * * *',
      timezone: 'Not/AZone',
    } as never);
    expect(ignored.schedule.tz).toBe('UTC');
    await store.close();
  });

  it('update 修改 schedule 重算 nextRunAt 并唤醒；非法表达式不改库', async () => {
    const { service, store, wakes } = await makeService();
    const job = await service.create({
      name: 'edit-me',
      prompt: 'p',
      expression: '0 8 * * *',
    });
    const beforeWake = wakes();

    const updated = await service.update(job.id, {
      expression: '0 10 * * *',
    });
    expect(updated?.nextRunAt).toBe('2026-01-01T10:00:00.000Z');
    expect(wakes()).toBe(beforeWake + 1);

    await expect(
      service.update(job.id, { expression: 'invalid expr' })
    ).rejects.toThrow();
    const loaded = await store.getJob(job.id);
    expect(loaded?.schedule.expr).toBe('0 10 * * *');
    expect(wakes()).toBe(beforeWake + 1);
    await store.close();
  });

  it('pause/resume 收敛为单一状态（state 与 enabled 同步），恢复重算未来时点', async () => {
    const { service, store, wakes } = await makeService();
    const job = await service.create({
      name: 'pause-resume',
      prompt: 'p',
      expression: '0 9 * * *',
    });

    const paused = await service.pause(job.id, '维护');
    expect(paused?.state).toBe('paused');
    expect(paused?.enabled).toBe(false);
    expect(paused?.nextRunAt).toBeUndefined();

    const resumed = await service.resume(job.id);
    expect(resumed?.state).toBe('scheduled');
    expect(resumed?.enabled).toBe(true);
    expect(resumed?.nextRunAt).toBe('2026-01-01T09:00:00.000Z');
    expect(wakes()).toBeGreaterThanOrEqual(3);
    await store.close();
  });

  it('update enabled=false/true 复用 pause/resume 语义', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'toggle',
      prompt: 'p',
      expression: '0 9 * * *',
    });

    const disabled = await service.update(job.id, { enabled: false });
    expect(disabled?.state).toBe('paused');
    expect(disabled?.nextRunAt).toBeUndefined();

    const enabled = await service.update(job.id, { enabled: true });
    expect(enabled?.state).toBe('scheduled');
    expect(enabled?.nextRunAt).toBe('2026-01-01T09:00:00.000Z');
    await store.close();
  });

  it('runNow 不修改 nextRunAt/state（暂停任务也可手动执行）', async () => {
    const seen: string[] = [];
    const store = new CronJobStore(join(dir, `cron-${dbSeq++}.db`));
    opened.push(store);
    await store.init();
    const service = new CronService(store, {
      now: () => NOW,
      wake: () => {},
      manualRunner: async (job): Promise<CronJobResult> => {
        seen.push(job.id);
        return {
          success: true,
          output: 'manual',
          finalResponse: 'manual',
          durationMs: 1,
        };
      },
    });
    const job = await service.create({
      name: 'manual',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    await service.pause(job.id, '暂停中');

    const result = await service.runNow(job.id);
    expect(result.success).toBe(true);
    expect(seen).toEqual([job.id]);
    const after = await store.getJob(job.id);
    expect(after?.state).toBe('paused');
    expect(after?.nextRunAt).toBeUndefined();
    await store.close();
  });

  it('update 支持跨调度类型切换（interval → cron / cron → at once）', async () => {
    const { service } = await makeService();
    const interval = await service.create({
      name: 'switch-kind',
      prompt: 'p',
      scheduleMode: 'every',
      everyValue: 30,
      everyUnit: 'minutes',
    });
    expect(interval.schedule.kind).toBe('interval');

    const asCron = await service.update(interval.id, {
      expression: '0 9 * * *',
    });
    expect(asCron?.schedule.kind).toBe('cron');
    expect(asCron?.schedule.expr).toBe('0 9 * * *');
    expect(asCron?.nextRunAt).toBeDefined();

    const asOnce = await service.update(interval.id, {
      scheduleMode: 'at',
      atHour: '09',
      atMinute: '30',
    });
    expect(asOnce?.schedule.kind).toBe('once');
    expect(asOnce?.nextRunAt).toBe(asOnce?.schedule.runAt);
  });

  it('update 乐观并发：expectedUpdatedAt 过期 ⇒ 冲突拒绝且不落库', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'optimistic',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    expect(typeof job.updatedAt).toBe('number');
    const staleUpdatedAt = job.updatedAt!;
    await new Promise((r) => setTimeout(r, 5));
    await service.update(job.id, { name: 'first-writer' });

    await expect(
      service.update(job.id, {
        name: 'second-writer',
        expectedUpdatedAt: staleUpdatedAt,
      })
    ).rejects.toThrow(/冲突|版本/);
    expect((await store.getJob(job.id))?.name).toBe('first-writer');
  });

  it('不支持的投递方式创建即拒绝（announce/webhook 尚未实现）', async () => {
    const { service, store } = await makeService();
    const before = (await store.loadJobs()).length;
    await expect(
      service.create({
        name: 'bad-deliver',
        prompt: 'p',
        expression: '0 9 * * *',
        deliver: 'webhook',
      })
    ).rejects.toThrow();
    expect((await store.loadJobs()).length).toBe(before);
  });

  it('create(enabled=false) 直接进入 paused 且无 nextRunAt', async () => {
    const { service, store } = await makeService();
    const job = await service.create({
      name: 'disabled',
      prompt: 'p',
      expression: '0 9 * * *',
      enabled: false,
    });
    expect(job.state).toBe('paused');
    expect(job.enabled).toBe(false);
    expect(job.nextRunAt).toBeUndefined();
    await store.close();
  });
});
