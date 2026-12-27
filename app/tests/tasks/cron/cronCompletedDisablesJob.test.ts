/**
 * Issue #784：完成任务必须收敛 enabled=false 且清空 nextRunAt
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-completed-disabled-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 1,
};

function makeJob(id: string, overrides: Partial<CronJob> = {}): CronJob {
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: 1, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() + 60_000).toISOString(),
    deliver: 'local',
    ...overrides,
  };
}

describe('完成任务 enabled 收敛', () => {
  it('scheduler 完成收尾与 updateJobState completed 都置 enabled=false', async () => {
    const store = new CronJobStore(join(dir, `completed-${seq++}.db`));
    await store.init();
    try {
      const job = makeJob(`scheduler-${seq++}`);
      await store.upsertJob(job);
      const scheduler = new CronScheduler(
        store,
        { executeJob: async () => OK_RESULT },
        { enableLock: false }
      );
      try {
        await scheduler.runJob(job);
      } finally {
        scheduler.stop();
      }
      const finished = await store.getJob(job.id);
      expect(finished?.state).toBe('completed');
      expect(finished?.enabled).toBe(false);
      expect(finished?.nextRunAt).toBeUndefined();

      const direct = makeJob(`direct-${seq++}`);
      await store.upsertJob(direct);
      await store.updateJobState(direct.id, 'completed');
      const updated = await store.getJob(direct.id);
      expect(updated?.state).toBe('completed');
      expect(updated?.enabled).toBe(false);
      expect(updated?.nextRunAt).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
