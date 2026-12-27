/**
 * Issue #1019：loadJobs({ ids: [] }) 必须返回空数组而非全量任务
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-loadjobs-empty-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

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
    deliver: 'local',
  };
}

describe('CronJobStore.loadJobs 空 ids 过滤', () => {
  it('ids=[] 返回空，按单个 id 只返回匹配，不传 ids 返回全量', async () => {
    const store = new CronJobStore(join(dir, 'empty-ids.db'));
    await store.init();
    try {
      await store.upsertJob(makeJob('job-a'));
      await store.upsertJob(makeJob('job-b'));

      expect(await store.loadJobs({ ids: [] })).toEqual([]);
      const single = await store.loadJobs({ ids: ['job-a'] });
      expect(single.map((job) => job.id)).toEqual(['job-a']);
      const all = await store.loadJobs();
      expect(all.map((job) => job.id).sort()).toEqual(['job-a', 'job-b']);
    } finally {
      await store.close();
    }
  });
});
