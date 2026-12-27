/**
 * Issue #1063：重复 completeJob 不得覆盖运行中暂停/失败自动禁用状态
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-duplicate-complete-'));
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
const FAIL_RESULT: CronJobResult = {
  success: false,
  output: '',
  finalResponse: '',
  error: 'boom',
  durationMs: 1,
};

function makeJob(id: string): CronJob {
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: 1, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T00:00:00.000Z',
    deliver: 'local',
  };
}

describe('重复 completeJob 覆盖问题', () => {
  it('repeat 达标任务运行中暂停结束保持 paused', async () => {
    const store = new CronJobStore(join(dir, `pause-${seq++}.db`));
    await store.init();
    try {
      const service = new CronService(store, {
        now: () => NOW,
        wake: () => {},
        timezone: 'UTC',
      });
      const job = await service.create({
        name: 'pause-final',
        prompt: 'p',
        expression: '0 9 * * *',
        repeat: { times: 1 },
      });
      const scheduler = new CronScheduler(
        store,
        {
          executeJob: async () => {
            await service.pause(job.id, '用户暂停');
            return OK_RESULT;
          },
        },
        { enableLock: false }
      );
      try {
        await scheduler.runJob(job);
      } finally {
        scheduler.stop();
      }
      const loaded = await store.getJob(job.id);
      expect(loaded?.state).toBe('paused');
      expect(loaded?.enabled).toBe(false);
      expect(loaded?.nextRunAt).toBeUndefined();
      expect(loaded?.pausedReason).toContain('用户暂停');
    } finally {
      await store.close();
    }
  });

  it('repeat 达标最后失败自动禁用结束保持 paused 与原因', async () => {
    const store = new CronJobStore(join(dir, `fail-${seq++}.db`));
    await store.init();
    try {
      const job = makeJob(`auto-disable-${seq++}`);
      job.maxConsecutiveErrors = 1;
      await store.upsertJob(job);
      const scheduler = new CronScheduler(
        store,
        { executeJob: async () => FAIL_RESULT },
        { enableLock: false }
      );
      try {
        await scheduler.runJob(job);
      } finally {
        scheduler.stop();
      }
      const loaded = await store.getJob(job.id);
      expect(loaded?.state).toBe('paused');
      expect(loaded?.enabled).toBe(false);
      expect(loaded?.nextRunAt).toBeUndefined();
      expect(loaded?.pausedReason).toContain('连续失败 1 次（上限 1）');
    } finally {
      await store.close();
    }
  });
});
