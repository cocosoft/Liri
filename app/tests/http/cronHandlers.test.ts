/**
 * Cron HTTP handlers — Phase 0 / Task 0-1 统一入口行为
 *
 * 锁住：
 * - POST /v1/cron scheduleMode=at 创建一次性 once（含 timezone 落库），非法表达式 400；
 * - PUT /v1/cron/:id 改表达式重算 nextRunAt，非法表达式 400 且不改库；
 * - POST /v1/cron/:id/run 走立即执行且不修改 nextRunAt/state。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type http from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { CronJobStore } from '@modules/tasks/cron/CronJobStore';
import { CronService } from '@modules/tasks/cron/CronService';
import type { CronJobResult } from '@modules/tasks/cron/types';

const dir = mkdtempSync(join(tmpdir(), 'cron-handlers-'));
let dbSeq = 0;
let activePort: unknown = null;
const cleanups: Array<() => Promise<void>> = [];

const cronChangeNotices: Array<{
  jobId: string;
  name: string;
  action: string;
  targetKind?: string;
  targetSessionId?: string;
  sessionKey?: string;
}> = [];

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getTaskOpsPort: async () => activePort,
  getSession: async (id: string) =>
    id === 'session-a' ? { id, status: 'active' } : undefined,
} as never);

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const {
  handleCreateCron,
  handleUpdateCron,
  handleRunCron,
  handleCronStatus,
  handleCronLimits,
  handleCronRuns,
  handleCronJobHistory,
  handleDeleteCron,
  handleDeleteEndedCron,
  handleGetCron,
  handlePauseCron,
  handlePreviewCron,
  handleResumeCron,
} = await import('../../src/infrastructure/http/handlers/cron-handlers');
const { setCronChangeListener } =
  await import('@openliri/tasks/cron/changeNotifier');
const { getApplicationTimezone } =
  await import('@openliri/tasks/cron/CronService');
setCronChangeListener((notice) => {
  cronChangeNotices.push(notice);
});

function makeReq(
  method: string,
  url: string,
  body?: Record<string, unknown>
): http.IncomingMessage {
  const raw = body ? JSON.stringify(body) : '';
  return {
    url,
    method,
    headers: {},
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data' && raw) cb(Buffer.from(raw));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

interface CapturedRes {
  status?: number;
  body: string;
  res: http.ServerResponse;
}

function makeRes(): CapturedRes {
  const captured: CapturedRes = {
    body: '',
    res: undefined as unknown as http.ServerResponse,
  };
  captured.res = {
    writeHead(status: number) {
      captured.status = status;
      return captured.res;
    },
    end(chunk?: string) {
      if (chunk) captured.body += chunk;
      return captured.res;
    },
  } as unknown as http.ServerResponse;
  return captured;
}

async function setup(
  manualRunner?: (job: unknown) => Promise<CronJobResult>,
  queryPageOverride?: (
    opts: Record<string, unknown>
  ) => Promise<Record<string, unknown>>,
  onRunLogClose?: () => void,
  onJobStoreClose?: () => void
) {
  const dbPath = join(dir, `cron-${dbSeq++}.db`);
  const store = new CronJobStore(dbPath);
  await store.init();
  const service = new CronService(store, {
    wake: () => {},
    manualRunner: manualRunner
      ? (job) => manualRunner(job)
      : async () => ({
          success: true,
          output: 'ok',
          finalResponse: 'ok',
          durationMs: 1,
        }),
  });
  activePort = {
    getCronSchedulerStatus: async () => null,
    createCronRunLog: async () => ({
      init: async () => {},
      queryPage:
        queryPageOverride ??
        (async (opts: { limit?: number; offset?: number }) => ({
          entries: [],
          total: 0,
          offset: opts.offset ?? 0,
          limit: opts.limit ?? 50,
          hasMore: false,
        })),
      close: async () => {
        onRunLogClose?.();
      },
    }),
    createCronDeliveryQueue: async () => ({
      init: async () => {},
      getStats: async () => ({
        pending: 1,
        processing: 0,
        completed: 2,
        failed: 0,
        total: 3,
      }),
      close: async () => {},
    }),
    createCronJobStore: async () => ({
      init: async () => {},
      loadJobs: () => store.loadJobs(),
      getJob: async (id: string) => (await store.getJob(id)) ?? null,
      upsertJob: (job: unknown) => store.upsertJob(job as never),
      deleteJob: (id: string) => store.deleteJob(id),
      getStats: () => store.getStats(),
      listEnabledJobs: () => store.listEnabledJobs(),
      close: async () => {
        onJobStoreClose?.();
      },
    }),
    createCronService: async () => ({
      create: (input: Record<string, unknown>) =>
        service.create(input as never),
      update: (id: string, patch: Record<string, unknown>) =>
        service.update(id, patch as never),
      pause: (id: string, reason?: string) => service.pause(id, reason),
      resume: (id: string) => service.resume(id),
      runNow: (id: string) => service.runNow(id),
      delete: (id: string) => service.delete(id),
      close: async () => {},
    }),
    wakeCronScheduler: async () => {},
  };
  cleanups.push(async () => {
    await store.close();
  });
  return { store, service };
}

beforeEach(() => {
  activePort = null;
});

describe('cron handlers（统一 CronService 入口）', () => {
  test('POST /v1/cron：at → 一次性 once + 应用时区落库', async () => {
    const { store } = await setup();
    const res = makeRes();
    await handleCreateCron(
      makeReq('POST', '/v1/cron', {
        name: 'at-once',
        prompt: 'p',
        scheduleMode: 'at',
        atHour: '09',
        atMinute: '30',
        timezone: 'UTC',
      }),
      res.res
    );

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { id: string; scheduleMode: string };
    expect(body.scheduleMode).toBe('once');
    const job = await store.getJob(body.id);
    expect(job?.schedule.kind).toBe('once');
    expect(job?.schedule.tz).toBe(getApplicationTimezone());
    expect(job?.schedule.runAt).toBeDefined();
    expect(job?.repeat.times).toBe(1);
    expect(job?.nextRunAt).toBe(job?.schedule.runAt);
  });

  test('POST /v1/cron/preview：按应用时区返回 nextRunAt，非法调度 400', async () => {
    const ok = makeRes();
    await handlePreviewCron(
      makeReq('POST', '/v1/cron/preview', {
        scheduleMode: 'cron',
        expression: '0 9 * * *',
        timezone: 'UTC',
      }),
      ok.res
    );
    expect(ok.status).toBe(200);
    const body = JSON.parse(ok.body) as {
      schedule: { tz?: string };
      nextRunAt?: string;
    };
    expect(body.schedule.tz).toBe(getApplicationTimezone());
    expect(body.nextRunAt).toBeDefined();

    const bad = makeRes();
    await handlePreviewCron(
      makeReq('POST', '/v1/cron/preview', {
        scheduleMode: 'cron',
        expression: 'bad expr',
      }),
      bad.res
    );
    expect(bad.status).toBe(400);
    expect(
      (JSON.parse(bad.body) as { error?: { code?: string } }).error?.code
    ).toBe('cron/input-invalid');
  });

  test('HTTP 忽略任务时区：创建使用应用时区，旧任务更新时迁移', async () => {
    const { store, service } = await setup();
    const appTimezone = getApplicationTimezone();
    const createRes = makeRes();
    await handleCreateCron(
      makeReq('POST', '/v1/cron', {
        name: 'tz-follow-app',
        prompt: 'p',
        expression: '0 9 * * *',
        timezone: 'UTC',
      }),
      createRes.res
    );
    expect(createRes.status).toBe(200);
    const createdId = (JSON.parse(createRes.body) as { id: string }).id;
    expect((await store.getJob(createdId))?.schedule.tz).toBe(appTimezone);

    const foreignTimezone = appTimezone === 'UTC' ? 'Asia/Shanghai' : 'UTC';
    const legacyBase = await service.create({
      name: 'legacy-tz',
      prompt: 'p',
      expression: '0 8 * * *',
    });
    const legacyRecord = (await store.getJob(legacyBase.id))!;
    await store.upsertJob({
      ...legacyRecord,
      schedule: { ...legacyRecord.schedule, tz: foreignTimezone },
    });
    const legacy = { id: legacyBase.id };
    const updateRes = makeRes();
    await handleUpdateCron(
      makeReq('PUT', `/v1/cron/${legacy.id}`, {
        name: 'legacy-tz-migrated',
      }),
      updateRes.res,
      legacy.id
    );
    expect(updateRes.status).toBe(200);
    expect((await store.getJob(legacy.id))?.schedule.tz).toBe(appTimezone);
  });

  test('GET /v1/cron/runs 已认证身份始终携带归属 jobIds（jobId 不能绕过）', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const { service } = await setup(undefined, async (opts) => {
      captured.push(opts);
      return {
        entries: [],
        total: 0,
        offset: Number(opts.offset ?? 0),
        limit: Number(opts.limit ?? 50),
        hasMore: false,
      };
    });
    const aliceJob = await service.create({
      name: 'runs-owner-a',
      prompt: 'p',
      expression: '0 9 * * *',
      ownerKey: 'acme:alice',
    });
    const bobJob = await service.create({
      name: 'runs-owner-b',
      prompt: 'p',
      expression: '0 9 * * *',
      ownerKey: 'acme:bob',
    });
    const res = makeRes();
    await runWithPrincipal(
      { tenantId: 'acme', userId: 'bob', roles: ['user'] },
      () =>
        handleCronRuns(
          makeReq('GET', `/v1/cron/runs?jobId=${aliceJob.id}`),
          res.res,
          `/v1/cron/runs?jobId=${aliceJob.id}`
        )
    );

    expect(res.status).toBe(200);
    expect(captured[0]?.jobId).toBe(aliceJob.id);
    expect(captured[0]?.jobIds).toEqual([bobJob.id]);
  });

  test('GET /v1/cron/runs queryPage 抛错时仍关闭 runLog 并返回错误', async () => {
    let closeCalls = 0;
    await setup(
      undefined,
      async () => {
        throw new Error('runs query failed');
      },
      () => {
        closeCalls += 1;
      }
    );
    const res = makeRes();
    await handleCronRuns(
      makeReq('GET', '/v1/cron/runs'),
      res.res,
      '/v1/cron/runs'
    );

    expect(closeCalls).toBe(1);
    expect(res.status).toBe(500);
  });

  test('GET /v1/cron/:id/history jobStore.getJob 抛错时仍关闭 store', async () => {
    let closeCalls = 0;
    const { store } = await setup(undefined, undefined, undefined, () => {
      closeCalls += 1;
    });
    await store.close();
    const res = makeRes();
    await handleCronJobHistory(
      makeReq('GET', '/v1/cron/job-x/history'),
      res.res,
      'job-x',
      '/v1/cron/job-x/history'
    );

    expect(closeCalls).toBe(1);
    expect(res.status).toBe(500);
  });

  test('POST /v1/cron：非法 cron 表达式 400 且不落库', async () => {
    const { store } = await setup();
    const res = makeRes();
    await handleCreateCron(
      makeReq('POST', '/v1/cron', {
        name: 'bad',
        prompt: 'p',
        expression: 'not a cron',
      }),
      res.res
    );

    expect(res.status).toBe(400);
    expect((await store.loadJobs()).length).toBe(0);
  });

  test('PUT /v1/cron/:id：改表达式重算 nextRunAt；非法表达式 400 不改库', async () => {
    const { store, service } = await setup();
    const created = await service.create({
      name: 'edit',
      prompt: 'p',
      expression: '0 0 * * *',
    });

    const res = makeRes();
    await handleUpdateCron(
      makeReq('PUT', `/v1/cron/${created.id}`, { expression: '0 1 * * *' }),
      res.res,
      created.id
    );
    expect(res.status).toBe(200);
    const updated = await store.getJob(created.id);
    expect(updated?.schedule.expr).toBe('0 1 * * *');
    expect(updated?.schedule.tz).toBe(getApplicationTimezone());
    expect(updated?.nextRunAt).toBeDefined();
    const localHour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: getApplicationTimezone(),
        hour: '2-digit',
        hour12: false,
      })
        .formatToParts(new Date(updated!.nextRunAt!))
        .find((part) => part.type === 'hour')?.value
    );
    expect(localHour).toBe(1);

    const bad = makeRes();
    await handleUpdateCron(
      makeReq('PUT', `/v1/cron/${created.id}`, {
        expression: 'bad expr',
      }),
      bad.res,
      created.id
    );
    expect(bad.status).toBe(400);
    expect((await store.getJob(created.id))?.schedule.expr).toBe('0 1 * * *');
  });

  test('POST /v1/cron/:id/run：立即执行但 nextRunAt/state 不变', async () => {
    const ran: string[] = [];
    const { store, service } = await setup(async (job) => {
      ran.push((job as { id: string }).id);
      return {
        success: true,
        output: 'manual',
        finalResponse: 'manual',
        durationMs: 1,
      };
    });
    const created = await service.create({
      name: 'run-now',
      prompt: 'p',
      expression: '0 0 * * *',
    });
    await service.pause(created.id, '暂停');
    const before = await store.getJob(created.id);

    const res = makeRes();
    await handleRunCron(
      makeReq('POST', `/v1/cron/${created.id}/run`),
      res.res,
      created.id
    );

    expect(res.status).toBe(200);
    expect(ran).toEqual([created.id]);
    const after = await store.getJob(created.id);
    expect(after?.state).toBe('paused');
    expect(after?.nextRunAt).toBe(before?.nextRunAt);
  });

  test('GET /v1/cron/status 已认证身份仅统计自己的任务', async () => {
    const { service } = await setup();
    await service.create({
      name: 'alice-job',
      prompt: 'p',
      expression: '0 9 * * *',
      ownerKey: 'acme:alice',
    });
    const bobScheduled = await service.create({
      name: 'bob-scheduled',
      prompt: 'p',
      expression: '0 10 * * *',
      ownerKey: 'acme:bob',
    });
    const bobPaused = await service.create({
      name: 'bob-paused',
      prompt: 'p',
      expression: '0 11 * * *',
      ownerKey: 'acme:bob',
    });
    await service.pause(bobPaused.id, 'paused');

    const res = makeRes();
    await runWithPrincipal(
      { tenantId: 'acme', userId: 'bob', roles: ['user'] },
      () => handleCronStatus(makeReq('GET', '/v1/cron/status'), res.res)
    );

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      totalJobs: number;
      pausedJobs: number;
      activeJobs: number;
      nextWakeAt?: number;
      deliveryQueue?: unknown;
    };
    expect(body.totalJobs).toBe(2);
    expect(body.pausedJobs).toBe(1);
    expect(body.activeJobs).toBe(0);
    expect(body.nextWakeAt).toBe(Date.parse(bobScheduled.nextRunAt!));
    expect(body.deliveryQueue).toBeUndefined();
  });

  test('GET /v1/cron/status：空调度器回退统计与运行态字段一致', async () => {
    const { service } = await setup();
    await service.create({
      name: 'scheduled-job',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    const paused = await service.create({
      name: 'paused-job',
      prompt: 'p',
      expression: '0 8 * * *',
    });
    await service.pause(paused.id, '暂停');

    const res = makeRes();
    await handleCronStatus(makeReq('GET', '/v1/cron/status'), res.res);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      running: boolean;
      activeJobs: number;
      totalJobs: number;
      pausedJobs: number;
      completedJobs: number;
      failedJobs: number;
      queuedJobs: number;
      deliveryQueue?: {
        pending: number;
        processing: number;
        completed: number;
        failed: number;
        total: number;
      };
      nextWakeAt?: number;
    };
    expect(body.running).toBe(false);
    expect(body.activeJobs).toBe(0);
    expect(body.totalJobs).toBe(2);
    expect(body.pausedJobs).toBe(1);
    expect(body.completedJobs).toBe(0);
    expect(body.failedJobs).toBe(0);
    expect(body.queuedJobs).toBe(0);
    expect(body.deliveryQueue).toEqual({
      pending: 1,
      processing: 0,
      completed: 2,
      failed: 0,
      total: 3,
    });
    expect(typeof body.nextWakeAt).toBe('number');
  });

  test('GET /v1/cron/limits 返回最小投递间隔', async () => {
    const res = makeRes();
    await handleCronLimits(makeReq('GET', '/v1/cron/limits'), res.res);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      minDeliveryIntervalMs: number;
      newTargetMinDeliveryIntervalMs: number;
      manualRunCooldownMs: number;
    };
    expect(body.minDeliveryIntervalMs).toBe(60_000);
    expect(body.newTargetMinDeliveryIntervalMs).toBe(60_000);
    expect(body.manualRunCooldownMs).toBe(60_000);
  });

  test('GET /v1/cron/:id/history 校验归属并返回分页；不存在 404', async () => {
    const { service } = await setup();
    const created = await service.create({
      name: 'history-job',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    const res = makeRes();
    await handleCronJobHistory(
      makeReq('GET', `/v1/cron/${created.id}/history?limit=10`),
      res.res,
      created.id,
      `/v1/cron/${created.id}/history?limit=10`
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { limit: number; total: number };
    expect(body.limit).toBe(10);
    expect(body.total).toBe(0);

    const missing = makeRes();
    await handleCronJobHistory(
      makeReq('GET', '/v1/cron/no-such/history'),
      missing.res,
      'no-such',
      '/v1/cron/no-such/history'
    );
    expect(missing.status).toBe(404);
  });

  test('DELETE /v1/cron/ended 批量清理已结束任务', async () => {
    const { store, service } = await setup();
    const ended = await service.create({
      name: 'ended-job',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    const active = await service.create({
      name: 'active-job',
      prompt: 'p',
      expression: '0 8 * * *',
    });
    await store.updateJobState(ended.id, 'completed');

    const res = makeRes();
    await handleDeleteEndedCron(makeReq('DELETE', '/v1/cron/ended'), res.res);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ deleted: 1 });
    expect(await store.getJob(ended.id)).toBeUndefined();
    expect(await store.getJob(active.id)).toBeDefined();
  });

  test('GET /v1/cron/:id 返回目标会话状态与历史摘要', async () => {
    const { service } = await setup();
    const created = await service.create({
      name: 'detail-job',
      prompt: 'p',
      expression: '0 9 * * *',
      target: { kind: 'session', sessionId: 'session-a' },
    });
    const res = makeRes();
    await handleGetCron(
      makeReq('GET', `/v1/cron/${created.id}`),
      res.res,
      created.id
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      id: string;
      targetSession?: { exists: boolean; archived: boolean };
      historySummary?: { total: number; recent: unknown[] };
    };
    expect(body.id).toBe(created.id);
    expect(body.targetSession).toEqual({ exists: true, archived: false });
    expect(body.historySummary).toEqual({ total: 0, recent: [] });
  });

  test('POST /v1/cron/:id/pause 与 /resume 独立切换状态', async () => {
    const { store, service } = await setup();
    const created = await service.create({
      name: 'pause-resume',
      prompt: 'p',
      expression: '0 9 * * *',
    });

    const paused = makeRes();
    await handlePauseCron(
      makeReq('POST', `/v1/cron/${created.id}/pause`),
      paused.res,
      created.id
    );
    expect(paused.status).toBe(200);
    expect((await store.getJob(created.id))?.state).toBe('paused');

    const resumed = makeRes();
    await handleResumeCron(
      makeReq('POST', `/v1/cron/${created.id}/resume`),
      resumed.res,
      created.id
    );
    expect(resumed.status).toBe(200);
    expect((await store.getJob(created.id))?.state).toBe('scheduled');
  });

  test('任务暂停/删除通过 CronService 广播关联 session 变更通知', async () => {
    const { service } = await setup();
    cronChangeNotices.length = 0;
    const created = await service.create({
      name: 'notify-job',
      prompt: 'p',
      expression: '0 9 * * *',
      target: { kind: 'session', sessionId: 'session-a' },
    });

    const paused = makeRes();
    await handlePauseCron(
      makeReq('POST', `/v1/cron/${created.id}/pause`),
      paused.res,
      created.id
    );
    expect(paused.status).toBe(200);
    expect(cronChangeNotices).toHaveLength(1);
    expect(cronChangeNotices[0]).toMatchObject({
      jobId: created.id,
      name: 'notify-job',
      action: 'pause',
      targetKind: 'session',
      targetSessionId: 'session-a',
    });

    const deleted = makeRes();
    await handleDeleteCron(
      makeReq('DELETE', `/v1/cron/${created.id}`),
      deleted.res,
      created.id
    );
    expect(deleted.status).toBe(200);
    expect(cronChangeNotices).toHaveLength(2);
    expect(cronChangeNotices[1]).toMatchObject({
      jobId: created.id,
      action: 'delete',
    });
  });

  test('POST /v1/cron/:id/run 透传 execution-pending 错误码（409）', async () => {
    const { service } = await setup(async () => ({
      success: false,
      output: '',
      finalResponse: '',
      error: '作业正在执行中',
      code: 'cron/execution-pending',
      durationMs: 0,
    }));
    const created = await service.create({
      name: 'pending-job',
      prompt: 'p',
      expression: '0 9 * * *',
    });
    const res = makeRes();
    await handleRunCron(
      makeReq('POST', `/v1/cron/${created.id}/run`),
      res.res,
      created.id
    );
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({
      error: { message: '作业正在执行中', code: 'cron/execution-pending' },
    });
  });
});
