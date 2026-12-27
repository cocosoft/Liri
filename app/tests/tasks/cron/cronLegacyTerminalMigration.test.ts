/**
 * Issue #948：旧 completed/failed 行重新打开库后应自愈 enabled=false/nextRunAt 清空
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-legacy-terminal-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeLegacyJob(id: string, state: 'completed' | 'failed'): CronJob {
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
    repeat: { times: null, completed: 1 },
    enabled: true,
    state,
    createdAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2030-01-01T00:00:00.000Z',
    deliver: 'local',
  };
}

describe('旧终态任务迁移自愈', () => {
  it('reopen 后 completed/failed 行 enabled=false 且 nextRunAt 清空', async () => {
    const dbPath = join(dir, 'legacy.db');
    const first = new CronJobStore(dbPath);
    await first.init();
    await first.upsertJob(makeLegacyJob('legacy-completed', 'completed'));
    await first.upsertJob(makeLegacyJob('legacy-failed', 'failed'));
    await first.close();

    const reopened = new CronJobStore(dbPath);
    await reopened.init();
    try {
      for (const id of ['legacy-completed', 'legacy-failed']) {
        const job = await reopened.getJob(id);
        expect(job?.enabled).toBe(false);
        expect(job?.nextRunAt).toBeUndefined();
      }
    } finally {
      await reopened.close();
    }
  });
});
