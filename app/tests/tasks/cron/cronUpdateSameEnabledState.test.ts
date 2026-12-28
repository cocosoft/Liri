/**
 * Issue #752：enabled 同状态更新不应触发非法状态转移
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';

const dir = mkdtempSync(join(tmpdir(), 'cron-update-same-enabled-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

describe('enabled 同状态更新', () => {
  it('已启用任务 enabled:true 与已暂停任务 enabled:false 均可保存', async () => {
    const store = new CronJobStore(join(dir, `same-enabled-${seq++}.db`));
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
        timezone: 'UTC',
      });
      const scheduled = await service.create({
        name: 'enabled-original',
        prompt: 'p',
        expression: '0 9 * * *',
      });
      const updated = await service.update(scheduled.id, {
        name: 'enabled-edited',
        enabled: true,
      });
      expect(updated?.name).toBe('enabled-edited');
      expect(updated?.state).toBe('scheduled');
      expect(updated?.enabled).toBe(true);
      expect(updated?.nextRunAt).toBe('2026-01-01T09:00:00.000Z');

      const rescheduled = await service.update(scheduled.id, {
        expression: '0 11 * * *',
        enabled: true,
      });
      expect(rescheduled?.schedule.expr).toBe('0 11 * * *');
      expect(rescheduled?.nextRunAt).toBe('2026-01-01T11:00:00.000Z');

      const paused = await service.create({
        name: 'paused-original',
        prompt: 'p',
        expression: '0 10 * * *',
      });
      await service.pause(paused.id, '维护');
      const pausedUpdated = await service.update(paused.id, {
        name: 'paused-edited',
        enabled: false,
      });
      expect(pausedUpdated?.name).toBe('paused-edited');
      expect(pausedUpdated?.state).toBe('paused');
      expect(pausedUpdated?.enabled).toBe(false);
      expect(pausedUpdated?.nextRunAt).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
