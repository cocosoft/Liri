/**
 * Issue #494：连续失败自动禁用状态收敛
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-auto-disable-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'auto-disable-job',
    name: 'auto-disable',
    prompt: 'p',
    schedule: {
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      display: '每天 09:00',
    },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T09:00:00.000Z',
    deliver: 'local',
    ...overrides,
  };
}

describe('自动禁用状态收敛', () => {
  it('disableJob 收敛为 paused、清理 nextRunAt 并写入 pausedReason', async () => {
    const store = new CronJobStore(join(dir, 'state.db'));
    await store.init();
    try {
      const job = makeJob();
      await store.upsertJob(job);
      const before = Date.now();
      const reason = '连续失败 1 次（上限 1）';
      await store.disableJob(job.id, reason);

      const loaded = await store.getJob(job.id);
      expect(loaded?.state).toBe('paused');
      expect(loaded?.enabled).toBe(false);
      expect(loaded?.nextRunAt).toBeUndefined();
      expect(loaded?.pausedReason).toContain(reason);
      expect(loaded?.pausedAt).toBeGreaterThanOrEqual(before);
      expect(loaded?.lastError).toContain(reason);
    } finally {
      await store.close();
    }
  });
});
