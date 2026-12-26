/**
 * `/cron` CLI 命令 — Phase 0 / Task 0-1 统一入口行为
 *
 * 锁住：
 * - add 统一走 CronService：cron 任务立即计算 nextRunAt；`at HH:MM` 为一次性 once；
 * - resume 按任务自身规则重算未来时点（不是固定 5 分钟后）。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { resolveDbPath } from '@openliri/infra/environment';

const dataDir = mkdtempSync(join(tmpdir(), 'cron-cli-'));
const oldDataDir = process.env.LIRI_DATA_DIR;

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
});

const cronModule = await import('../../src/commands/cron/Cron');
const Cron = cronModule.default;

afterAll(async () => {
  await cronModule.closeCronCommandStore();
  if (oldDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = oldDataDir;
  rmSync(dataDir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 50,
  });
});
const ctx = { sessionId: 'cli-test' } as never;

async function withStore<T>(
  fn: (store: CronJobStore) => Promise<T>
): Promise<T> {
  const store = new CronJobStore(resolveDbPath());
  await store.init();
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

describe('/cron 命令（统一 CronService）', () => {
  test('add cron 任务：计算 nextRunAt 并保存时区/silent', async () => {
    const res = await Cron.execute(
      'add cli-daily "0 9 * * *" --silent check health',
      ctx
    );
    expect(res.success).toBe(true);
    const job = await withStore((s) =>
      s.loadJobs().then((jobs) => jobs.find((j) => j.name === 'cli-daily'))
    );
    expect(job).toBeDefined();
    expect(job?.schedule.kind).toBe('cron');
    expect(job?.schedule.expr).toBe('0 9 * * *');
    expect(job?.nextRunAt).toBeDefined();
    expect(job?.silent).toBe(true);
  });

  test('add at 任务：一次性 once + runAt/nextRunAt', async () => {
    const res = await Cron.execute('add cli-once "at 09:30" check', ctx);
    expect(res.success).toBe(true);
    const job = await withStore((s) =>
      s.loadJobs().then((jobs) => jobs.find((j) => j.name === 'cli-once'))
    );
    expect(job?.schedule.kind).toBe('once');
    expect(job?.schedule.runAt).toBeDefined();
    expect(job?.nextRunAt).toBe(job?.schedule.runAt);
    expect(job?.repeat.times).toBe(1);
  });

  test('resume：按任务规则重算（interval 60m ≈ 1 小时后，而不是固定 5 分钟）', async () => {
    const add = await Cron.execute('add cli-resume "every 60m" check', ctx);
    expect(add.success).toBe(true);
    const job = await withStore((s) =>
      s.loadJobs().then((jobs) => jobs.find((j) => j.name === 'cli-resume'))
    );
    expect(job).toBeDefined();
    await withStore((s) => s.pauseJob(job!.id, 'test'));

    const before = Date.now();
    const res = await Cron.execute(`resume ${job!.id}`, ctx);
    expect(res.success).toBe(true);
    const resumed = await withStore((s) => s.getJob(job!.id));
    expect(resumed?.state).toBe('scheduled');
    expect(resumed?.enabled).toBe(true);
    const delta = Date.parse(resumed!.nextRunAt!) - before;
    expect(delta).toBeGreaterThan(55 * 60_000);
    expect(delta).toBeLessThan(65 * 60_000);
  });
});
