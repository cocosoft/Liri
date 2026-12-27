/**
 * Issue #1183：调度类型切换必须重算 repeat，完成后 once 改 cron 可重新启用
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-schedule-repeat-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

describe('调度类型切换 repeat 重算', () => {
  it('已完成 once 改 cron 可重新启用并重置 repeat', async () => {
    const store = new CronJobStore(join(dir, `once-${seq++}.db`));
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
        timezone: 'UTC',
      });
      const once = await service.create({
        name: 'once-to-cron',
        prompt: 'p',
        scheduleMode: 'at',
        atDate: '2026-01-02',
        atHour: '09',
        atMinute: '00',
        atSecond: '00',
      });
      expect(once.schedule.kind).toBe('once');

      const scheduler = new CronScheduler(
        store,
        { executeJob: async () => OK_RESULT },
        { enableLock: false }
      );
      try {
        await scheduler.runJob(once);
      } finally {
        scheduler.stop();
      }
      const finished = await store.getJob(once.id);
      expect(finished?.state).toBe('completed');
      expect(finished?.repeat).toEqual({ times: 1, completed: 1 });

      const restarted = await service.update(once.id, {
        scheduleMode: 'cron',
        expression: '0 9 * * *',
        enabled: true,
      });
      expect(restarted?.state).toBe('scheduled');
      expect(restarted?.enabled).toBe(true);
      expect(restarted?.schedule.kind).toBe('cron');
      expect(restarted?.repeat).toEqual({ times: null, completed: 0 });
      expect(restarted?.nextRunAt).toBe('2026-01-01T09:00:00.000Z');
    } finally {
      await store.close();
    }
  });

  it('interval → once → cron 切换 repeat.times 依次 null/1/null', async () => {
    const store = new CronJobStore(join(dir, `kinds-${seq++}.db`));
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
        timezone: 'UTC',
      });
      const interval = await service.create({
        name: 'kind-switch',
        prompt: 'p',
        scheduleMode: 'every',
        everyValue: 30,
        everyUnit: 'minutes',
      });
      expect(interval.schedule.kind).toBe('interval');
      expect(interval.repeat.times).toBeNull();

      const once = await service.update(interval.id, {
        scheduleMode: 'at',
        atDate: '2026-01-02',
        atHour: '09',
        atMinute: '00',
      });
      expect(once?.schedule.kind).toBe('once');
      expect(once?.repeat).toEqual({ times: 1, completed: 0 });

      const cron = await service.update(interval.id, {
        scheduleMode: 'cron',
        expression: '0 9 * * *',
      });
      expect(cron?.schedule.kind).toBe('cron');
      expect(cron?.repeat).toEqual({ times: null, completed: 0 });
    } finally {
      await store.close();
    }
  });
});
