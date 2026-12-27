/**
 * Issue #905：completed/failed 仅修改调度规则不得被静默重新启用
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';

const dir = mkdtempSync(join(tmpdir(), 'cron-terminal-edit-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

describe('终态/失败任务修改调度不自动启用', () => {
  it('仅改 expression 保持 completed/failed 且 enabled=false', async () => {
    const store = new CronJobStore(join(dir, `terminal-${seq++}.db`));
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
        timezone: 'UTC',
      });
      const completed = await service.create({
        name: 'completed-edit',
        prompt: 'p',
        expression: '0 9 * * *',
      });
      await store.updateJobState(completed.id, 'completed');
      const completedEdited = await service.update(completed.id, {
        expression: '0 11 * * *',
      });
      expect(completedEdited?.schedule.expr).toBe('0 11 * * *');
      expect(completedEdited?.state).toBe('completed');
      expect(completedEdited?.enabled).toBe(false);
      expect(completedEdited?.nextRunAt).toBeUndefined();

      const failed = await service.create({
        name: 'failed-edit',
        prompt: 'p',
        expression: '0 9 * * *',
      });
      await store.updateJobState(failed.id, 'failed');
      const failedEdited = await service.update(failed.id, {
        expression: '0 12 * * *',
      });
      expect(failedEdited?.schedule.expr).toBe('0 12 * * *');
      expect(failedEdited?.state).toBe('failed');
      expect(failedEdited?.enabled).toBe(false);
      expect(failedEdited?.nextRunAt).toBeUndefined();

      const enabled = await service.update(completed.id, {
        expression: '0 12 * * *',
        enabled: true,
      });
      expect(enabled?.state).toBe('scheduled');
      expect(enabled?.enabled).toBe(true);
      expect(enabled?.nextRunAt).toBe('2026-01-01T12:00:00.000Z');
    } finally {
      await store.close();
    }
  });
});
