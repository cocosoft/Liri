/**
 * Cron 影子模式（P3-3，2026-12-03）
 *
 * 锁定：`LOOP_SHADOW=observe` 时 `runJob` 不调用执行器、不发作业钩子、不投递，
 * 只写影子台账；调度状态仍推进（避免每 tick 重复记录）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronScheduler } from '@modules/tasks/cron/CronScheduler';
import type { CronJob } from '@modules/tasks/cron/types';
import {
  setLoopRunStoreForTest,
  type LoopRunInput,
  type LoopRunStore,
} from '@openliri/infra/system/loopRuns';

const dir = mkdtempSync(join(tmpdir(), 'cron-shadow-'));
const dbPath = join(dir, 'cron.db');
const shadowFile = join(dir, 'shadow.jsonl');
const prevMode = process.env.LOOP_SHADOW;
const prevFile = process.env.LOOP_SHADOW_FILE;

beforeAll(() => {
  process.env.LOOP_SHADOW = 'observe';
  process.env.LOOP_SHADOW_FILE = shadowFile;
  // 避免测试写入真实 loop_runs 库
  setLoopRunStoreForTest({
    record: async (_input: LoopRunInput) => {},
  } as unknown as LoopRunStore);
});

afterAll(async () => {
  setLoopRunStoreForTest(null);
  if (prevMode === undefined) delete process.env.LOOP_SHADOW;
  else process.env.LOOP_SHADOW = prevMode;
  if (prevFile === undefined) delete process.env.LOOP_SHADOW_FILE;
  else process.env.LOOP_SHADOW_FILE = prevFile;
  rmSync(dir, { recursive: true, force: true });
});

function makeJob(): CronJob {
  return {
    id: 'job-shadow',
    name: '影子巡检',
    prompt: '巡检',
    skills: [],
    schedule: { kind: 'interval', display: '每 60 分钟', minutes: 60 },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    deliver: 'local',
    createdAt: new Date().toISOString(),
    nextRunAt: new Date(Date.now() - 1000).toISOString(),
  };
}

describe('Cron 影子模式（P3-3）', () => {
  it('只记录不执行：执行器与钩子均不调用，台账留痕，调度推进', async () => {
    const store = new CronJobStore(dbPath);
    await store.init();
    await store.upsertJob(makeJob());

    let executed = 0;
    let started = 0;
    const scheduler = new CronScheduler(
      store,
      {
        executeJob: async () => {
          executed += 1;
          throw new Error('不应执行');
        },
        onJobStart: async () => {
          started += 1;
        },
      },
      { enableLock: false }
    );

    const job = await store.getJob('job-shadow');
    const result = await scheduler.runJob(job!);

    expect(executed).toBe(0);
    expect(started).toBe(0);
    expect(result.success).toBe(true);
    expect(result.output).toContain('[shadow]');

    const lines = readFileSync(shadowFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      loopType: 'cron',
      loopKey: 'job-shadow',
      triggerKind: 'schedule',
      detail: { name: '影子巡检' },
    });

    // 调度已推进：lastStatus=ok 且下次运行时间被重新计算
    const loaded = await store.getJob('job-shadow');
    expect(loaded?.lastStatus).toBe('ok');
    expect(loaded?.nextRunAt).toBeDefined();

    await store.close();
  });
});
