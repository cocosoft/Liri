/**
 * Issue #671：重新运行时必须重置 heartbeat_at，避免开工瞬间被判 stale
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-heartbeat-reset-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeJob(id: string, heartbeatAt: number): CronJob {
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    heartbeatAt,
    deliver: 'local',
  };
}

describe('markJobRunning heartbeat 重置', () => {
  it('旧 heartbeat 作业重新运行时重置为本次 runningAt，不被误判 stale', async () => {
    const store = new CronJobStore(join(dir, `hb-${seq++}.db`));
    await store.init();
    try {
      const now = Date.now();
      const job = makeJob('heartbeat-job', now - 60 * 60 * 1000);
      await store.upsertJob(job);

      await store.markJobRunning(job.id, now);

      const loaded = await store.getJob(job.id);
      expect(loaded?.state).toBe('running');
      expect(loaded?.heartbeatAt).toBe(now);
      expect(loaded?.runningAtMs).toBe(now);

      const stale = await store.findRunningJobs(now - 5 * 60 * 1000);
      expect(stale.some((item) => item.id === job.id)).toBe(false);
    } finally {
      await store.close();
    }
  });
});
