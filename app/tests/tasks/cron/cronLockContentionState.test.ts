/**
 * Issue #727：跨进程锁抢占失败不得把任务留在 running
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { createCronLock } from '@openliri/tasks/CrossProcessLock';
import type { CronJob, CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-lock-contention-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const OK_RESULT: CronJobResult = {
  success: true,
  output: 'ok',
  finalResponse: 'ok',
  durationMs: 5,
};

function makeJob(id: string): CronJob {
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: new Date(Date.now() - 1000).toISOString(),
    deliver: 'local',
  };
}

describe('跨进程锁抢占失败状态回滚', () => {
  it('返回 execution-pending 且任务状态回滚为 scheduled、不执行', async () => {
    const id = `lock-contention-${Date.now()}-${seq++}`;
    const store = new CronJobStore(join(dir, `lock-${seq++}.db`));
    await store.init();
    const job = makeJob(id);
    await store.upsertJob(job);
    const held = createCronLock(id);
    expect(held.tryAcquire()).toBe(true);
    let executed = 0;
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async () => {
          executed += 1;
          return OK_RESULT;
        },
      },
      { enableLock: false }
    );
    try {
      const result = await scheduler.runJob(job);
      expect(result.code).toBe('cron/execution-pending');
      expect(executed).toBe(0);
      const loaded = await store.getJob(id);
      expect(loaded?.state).toBe('scheduled');
    } finally {
      scheduler.stop();
      held.release();
      await store.close();
    }
  });
});
