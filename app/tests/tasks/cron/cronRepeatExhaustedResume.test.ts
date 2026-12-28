/**
 * Issue #625：重复次数耗尽任务禁止恢复
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';

const dir = mkdtempSync(join(tmpdir(), 'cron-repeat-exhausted-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

describe('重复次数耗尽恢复保护', () => {
  it('resume 与 enabled 更新拒绝耗尽任务，同 patch 提高次数后可恢复', async () => {
    const dbPath = join(dir, `repeat-${seq++}.db`);
    const store = new CronJobStore(dbPath);
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
      });
      const job = await service.create({
        name: 'exhausted',
        prompt: 'p',
        expression: '0 9 * * *',
        enabled: false,
        repeat: { times: 1, completed: 1 },
      });
      expect(job.state).toBe('paused');

      await expect(service.resume(job.id)).rejects.toThrow(/次数|重复/);
      expect((await store.getJob(job.id))?.state).toBe('paused');

      await expect(service.update(job.id, { enabled: true })).rejects.toThrow(
        /次数|重复/
      );
      expect((await store.getJob(job.id))?.state).toBe('paused');

      const resumed = await service.update(job.id, {
        enabled: true,
        repeat: { times: 2 },
      });
      expect(resumed?.state).toBe('scheduled');
      expect(resumed?.enabled).toBe(true);
    } finally {
      await store.close();
    }
  });
});
