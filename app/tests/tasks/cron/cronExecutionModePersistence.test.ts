/**
 * Issue #409：lightweight executionMode 持久化与旧任务迁移
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';
import type { CronJob } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-exec-mode-'));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

function legacyJob(overrides: Partial<CronJob> = {}): CronJob {
  const id = `legacy-${seq++}`;
  return {
    id,
    name: id,
    prompt: 'p',
    schedule: {
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      display: '每天 09:00',
    },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: '2026-01-01T00:00:00.000Z',
    deliver: 'local',
    ...overrides,
  };
}

describe('lightweight executionMode 持久化', () => {
  it('创建 lightweight 后重开库仍保持 executionMode', async () => {
    const dbPath = join(dir, `mode-${seq++}.db`);
    const store = new CronJobStore(dbPath);
    await store.init();
    const service = new CronService(store, { now: () => NOW, wake: () => {} });
    const job = await service.create({
      name: 'lightweight-job',
      prompt: 'p',
      expression: '0 9 * * *',
      executionMode: 'lightweight',
    });
    expect(job.executionMode).toBe('lightweight');
    expect((await store.getJob(job.id))?.executionMode).toBe('lightweight');
    await store.close();

    const reopened = new CronJobStore(dbPath);
    await reopened.init();
    expect((await reopened.getJob(job.id))?.executionMode).toBe('lightweight');
    await reopened.close();
  });

  it('重开库把旧无目标/无 agentId 任务迁移为 lightweight，有 target 的不迁移', async () => {
    const dbPath = join(dir, `legacy-${seq++}.db`);
    const store = new CronJobStore(dbPath);
    await store.init();
    const legacy = legacyJob();
    const targeted = legacyJob({ target: { kind: 'new_once' } });
    await store.upsertJob(legacy);
    await store.upsertJob(targeted);
    await store.close();

    const reopened = new CronJobStore(dbPath);
    await reopened.init();
    expect((await reopened.getJob(legacy.id))?.executionMode).toBe(
      'lightweight'
    );
    expect((await reopened.getJob(targeted.id))?.executionMode).toBeUndefined();
    await reopened.close();
  });
});
