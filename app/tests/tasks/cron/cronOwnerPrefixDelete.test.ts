/**
 * Issue #525：租户前缀删除必须精确匹配（禁止 LIKE 通配符误删）
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-owner-prefix-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeJob(id: string, ownerKey: string): CronJob {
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
    ownerKey,
  };
}

describe('CronJobStore.deleteByOwnerPrefix 精确匹配', () => {
  it('含 _/% 的前缀不误删其他租户任务', async () => {
    const store = new CronJobStore(join(dir, 'owners.db'));
    await store.init();
    try {
      await store.upsertJob(makeJob('a', 'acme_corp:a'));
      await store.upsertJob(makeJob('b', 'acme_corp:b'));
      await store.upsertJob(makeJob('x', 'acmeXcorp:a'));
      await store.upsertJob(makeJob('pct', 'acme%corp:a'));
      await store.upsertJob(makeJob('pct-x', 'acmeX%corp:a'));

      expect(await store.deleteByOwnerPrefix('acme_corp:')).toBe(2);
      let ids = (await store.loadJobs()).map((job) => job.id).sort();
      expect(ids).toEqual(['pct', 'pct-x', 'x']);

      expect(await store.deleteByOwnerPrefix('acme%:')).toBe(0);
      ids = (await store.loadJobs()).map((job) => job.id).sort();
      expect(ids).toEqual(['pct', 'pct-x', 'x']);

      expect(await store.deleteByOwnerPrefix('acme%corp:')).toBe(1);
      ids = (await store.loadJobs()).map((job) => job.id).sort();
      expect(ids).toEqual(['pct-x', 'x']);

      expect(await store.deleteByOwnerPrefix('')).toBe(0);
    } finally {
      await store.close();
    }
  });
});
