/**
 * Cron 执行目标模型与会话投递（Phase 1 / Task 1-1）
 *
 * 锁住：
 * - CronService 持久化 target（session / new_once / new），默认 new_once，非法 target 拒绝；
 * - runCronSessionJob：session 投递到已有会话；new_once 首次创建并复用；new 每次新建；
 *   投递带 source=schedule 与 jobId@scheduledAt 幂等键；目标会话不存在如实失败；
 * - CronExecutor：带 target 的任务走会话执行，不调用纯模型 provider。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { CronService } from '@modules/tasks/cron/CronService';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import type { CronJob } from '@modules/tasks/cron/types';
import {
  runCronSessionJob,
  type CronSessionDeliveryCore,
} from '../../../src/tasks/cron/cronSessionRunner';
import { createCronExecutor } from '../../../src/tasks/cron/CronExecutor';

const dir = mkdtempSync(join(tmpdir(), 'cron-target-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job-target-1',
    name: '会话任务',
    prompt: '巡检并汇报',
    skills: [],
    schedule: {
      kind: 'cron',
      display: '每天 9 点',
      expr: '0 9 * * *',
      tz: 'UTC',
    },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: new Date(NOW).toISOString(),
    nextRunAt: '2026-01-01T09:00:00.000Z',
    deliver: 'local',
    target: { kind: 'session', sessionId: 'session-existing' },
    ...overrides,
  };
}

function makeFakeCore(
  options: {
    existingSessions?: Set<string>;
    deliverOk?: boolean;
  } = {}
) {
  const existing = options.existingSessions ?? new Set<string>();
  const created: Array<{
    id?: string;
    title?: string;
    metadata?: Record<string, unknown>;
  }> = [];
  const delivered: Array<{
    sessionId: string;
    input: {
      content: string;
      source: string;
      inputId: string;
      idempotencyKey?: string;
    };
  }> = [];
  let seq = 0;
  const core: CronSessionDeliveryCore = {
    getSession: async (id) =>
      existing.has(id) ? { id, metadata: {} } : undefined,
    createSession: async (params) => {
      const id = params?.id ?? `session_new_${++seq}`;
      created.push({ ...params, id });
      existing.add(id);
      return { id };
    },
    deliverSessionMessage: async (sessionId, input) => {
      delivered.push({ sessionId, input });
      const ok = options.deliverOk !== false;
      return {
        ok,
        delivery: 'queued',
        ...(ok ? {} : { reason: 'queue_full' }),
      };
    },
  };
  return { core, created, delivered, existing };
}

describe('Cron 目标模型（CronService）', () => {
  it('省略 target 默认 new_once；显式 session/new_once/new 持久化', async () => {
    const store = new CronJobStore(join(dir, 'targets.db'));
    await store.init();
    const service = new CronService(store, { now: () => NOW, wake: () => {} });
    try {
      const defaultJob = await service.create({
        name: 'default-target',
        prompt: 'p',
        expression: '0 9 * * *',
        timezone: 'UTC',
      });
      expect(defaultJob.target).toEqual({ kind: 'new_once' });

      const sessionJob = await service.create({
        name: 'session-target',
        prompt: 'p',
        expression: '0 9 * * *',
        timezone: 'UTC',
        target: { kind: 'session', sessionId: 'session-1' },
      });
      expect(sessionJob.target).toEqual({
        kind: 'session',
        sessionId: 'session-1',
      });

      const newJob = await service.create({
        name: 'new-target',
        prompt: 'p',
        expression: '0 9 * * *',
        timezone: 'UTC',
        target: { kind: 'new' },
      });
      expect(newJob.target).toEqual({ kind: 'new' });

      const loaded = await store.getJob(sessionJob.id);
      expect(loaded?.target).toEqual({
        kind: 'session',
        sessionId: 'session-1',
      });
    } finally {
      await store.close();
    }
  });

  it('非法 target 拒绝且不落库', async () => {
    const store = new CronJobStore(join(dir, 'bad-target.db'));
    await store.init();
    const service = new CronService(store, { now: () => NOW, wake: () => {} });
    try {
      await expect(
        service.create({
          name: 'bad-target',
          prompt: 'p',
          expression: '0 9 * * *',
          timezone: 'UTC',
          target: { kind: 'session', sessionId: '' },
        })
      ).rejects.toThrow();
      expect((await store.loadJobs()).length).toBe(0);
    } finally {
      await store.close();
    }
  });
});

describe('runCronSessionJob（会话内执行）', () => {
  it('session 目标：投递到已有会话，带 source=schedule 与幂等键', async () => {
    const fake = makeFakeCore({
      existingSessions: new Set(['session-existing']),
    });
    const result = await runCronSessionJob(makeJob(), {
      core: fake.core,
      now: () => NOW,
    });

    expect(result.success).toBe(true);
    expect(fake.created.length).toBe(0);
    expect(fake.delivered.length).toBe(1);
    expect(fake.delivered[0]!.sessionId).toBe('session-existing');
    expect(fake.delivered[0]!.input.source).toBe('schedule');
    expect(fake.delivered[0]!.input.content).toContain('巡检并汇报');
    expect(fake.delivered[0]!.input.idempotencyKey).toBe(
      'cron:job-target-1@2026-01-01T09:00:00.000Z'
    );
  });

  it('new_once 目标：确定性会话 id，首次创建，第二次复用', async () => {
    const fake = makeFakeCore();
    const job = makeJob({
      id: 'once-job',
      target: { kind: 'new_once' },
    });

    const first = await runCronSessionJob(job, {
      core: fake.core,
      now: () => NOW,
    });
    expect(first.success).toBe(true);
    expect(fake.created.length).toBe(1);
    expect(fake.created[0]!.id).toBe('session_cron_once_once-job');
    expect(fake.created[0]!.title).toBe('会话任务');

    const second = await runCronSessionJob(job, {
      core: fake.core,
      now: () => NOW,
    });
    expect(second.success).toBe(true);
    expect(fake.created.length).toBe(1);
    expect(fake.delivered.length).toBe(2);
    expect(fake.delivered[1]!.sessionId).toBe('session_cron_once_once-job');
  });

  it('new 目标：每次投递都新建会话', async () => {
    const fake = makeFakeCore();
    const job = makeJob({ id: 'new-job', target: { kind: 'new' } });

    await runCronSessionJob(job, { core: fake.core, now: () => NOW });
    await runCronSessionJob(job, { core: fake.core, now: () => NOW });

    expect(fake.created.length).toBe(2);
    expect(fake.delivered.length).toBe(2);
    expect(fake.delivered[0]!.sessionId).not.toBe(fake.delivered[1]!.sessionId);
  });

  it('目标会话不存在 ⇒ 如实失败且不投递', async () => {
    const fake = makeFakeCore({ existingSessions: new Set() });
    const result = await runCronSessionJob(makeJob(), {
      core: fake.core,
      now: () => NOW,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('会话');
    expect(fake.delivered.length).toBe(0);
  });

  it('同会话并发到期任务：合并为一条批次消息且各自保留 occurrence', async () => {
    const fake = makeFakeCore({
      existingSessions: new Set(['session-existing']),
    });
    const jobA = makeJob({
      id: 'batch-a',
      prompt: 'A 巡检',
      nextRunAt: '2026-01-01T09:00:00.000Z',
    });
    const jobB = makeJob({
      id: 'batch-b',
      prompt: 'B 巡检',
      nextRunAt: '2026-01-01T09:00:05.000Z',
    });
    const [resA, resB] = await Promise.all([
      runCronSessionJob(jobA, {
        core: fake.core,
        now: () => NOW,
        coalesceWindowMs: 5,
      }),
      runCronSessionJob(jobB, {
        core: fake.core,
        now: () => NOW,
        coalesceWindowMs: 5,
      }),
    ]);
    expect(resA.success).toBe(true);
    expect(resB.success).toBe(true);
    expect(fake.delivered.length).toBe(1);
    const input = fake.delivered[0]!.input;
    expect(input.source).toBe('schedule');
    expect(input.content).toContain('[SCHEDULED TASKS]');
    expect(input.content).toContain('batch-a');
    expect(input.content).toContain('batch-b');
    expect(input.content).toContain('2026-01-01T09:00:05.000Z');
  });

  it('不同会话不合并：各自独立投递', async () => {
    const fake = makeFakeCore({
      existingSessions: new Set(['session-a', 'session-b']),
    });
    const [resA, resB] = await Promise.all([
      runCronSessionJob(
        makeJob({
          id: 'diff-a',
          target: { kind: 'session', sessionId: 'session-a' },
        }),
        { core: fake.core, now: () => NOW, coalesceWindowMs: 5 }
      ),
      runCronSessionJob(
        makeJob({
          id: 'diff-b',
          target: { kind: 'session', sessionId: 'session-b' },
        }),
        { core: fake.core, now: () => NOW, coalesceWindowMs: 5 }
      ),
    ]);
    expect(resA.success).toBe(true);
    expect(resB.success).toBe(true);
    expect(fake.delivered.length).toBe(2);
  });

  it('投递失败（如 queue_full）⇒ 如实失败', async () => {
    const fake = makeFakeCore({
      existingSessions: new Set(['session-existing']),
      deliverOk: false,
    });
    const result = await runCronSessionJob(makeJob(), {
      core: fake.core,
      now: () => NOW,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('queue_full');
  });
});

describe('CronExecutor 目标路由', () => {
  it('带 target 的任务走会话执行，不调用纯模型 provider', async () => {
    let providerCalled = false;
    const core = makeFakeCore({
      existingSessions: new Set(['session-existing']),
    });
    const seen: string[] = [];
    const executor = createCronExecutor(
      {
        id: 'fake-provider',
        chat: async () => {
          providerCalled = true;
          return { content: 'model' } as never;
        },
      } as never,
      {
        runSession: async (job) => {
          seen.push(job.id);
          return runCronSessionJob(job, { core: core.core, now: () => NOW });
        },
      }
    );

    const result = await executor(makeJob());
    expect(result.success).toBe(true);
    expect(providerCalled).toBe(false);
    expect(seen).toEqual(['job-target-1']);
  });
});
