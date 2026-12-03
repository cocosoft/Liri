/**
 * CronJobStore：`agentId` 持久化（P2-1，2026-12-03）
 *
 * 锁定：新列 `agent_id` 可写入/读回；未设置时为 undefined（不误写空串）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-agent-id-'));
const dbPath = join(dir, 'cron.db');

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job-agent-id',
    name: '按角色执行',
    prompt: '巡检',
    skills: [],
    schedule: { kind: 'interval', display: '每 60 分钟', minutes: 60 },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    deliver: 'local',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('CronJobStore agentId', () => {
  it('写入后可按 id 读回', async () => {
    const store = new CronJobStore(dbPath);
    await store.init();
    await store.upsertJob(makeJob({ agentId: 'reviewer' }));

    const loaded = await store.getJob('job-agent-id');
    expect(loaded?.agentId).toBe('reviewer');
    await store.close();
  });

  it('未配置 ⇒ undefined（不是空串）', async () => {
    const store = new CronJobStore(dbPath);
    await store.init();
    await store.upsertJob(makeJob({ id: 'job-no-agent' }));

    const loaded = await store.getJob('job-no-agent');
    expect(loaded?.agentId).toBeUndefined();
    await store.close();
  });
});
