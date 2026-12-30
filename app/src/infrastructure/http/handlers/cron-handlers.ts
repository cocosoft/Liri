// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { sendError, readRequestBody } from './handler-utils';

// C1（2026-09-30 D-101，`tasks` 域 P2）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type {
  CronJobRecord,
  CronJobStorePort,
  CronRunLogPort,
} from '@openliri/service/runtime/api/taskOpsPorts';
import {
  CRON_JOB_STATE,
  DEFAULT_CRON_DELIVERY_LIMITS,
  type CronDeliveryLimits,
} from '@openliri/tasks/cron/types';
import { normalizeCronSchedule } from '@openliri/tasks/cron/CronService';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
// 多租户 P3 归属助手（2026-11-24，R00-003 下沉）：原经动态导入 `@modules/tasks/...` 取用；
// 现位于 infra（只依赖内核身份原语）⇒ service 层可**静态**引用（service → infra 合法），
// 不再触犯 `module-registry/no-direct-module-import`。
import {
  canAccessCronJob,
  currentCronOwnerKey,
} from '@openliri/infra/utils/cronOwnership';

/** #2617：按 taskOps 复用已初始化的 CronJobStore，空闲 30s 后再关闭，避免每请求 init/close */
interface PooledCronJobStore {
  storePromise: Promise<CronJobStorePort>;
  inUse: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}
const cronJobStorePools = new WeakMap<object, PooledCronJobStore>();

/** 统一 CronJobStore 生命周期：init 后 try/finally close（异常路径也释放连接） */
async function withCronJobStore<T>(
  create: () => Promise<CronJobStorePort>,
  fnOrOwner: ((store: CronJobStorePort) => Promise<T>) | object,
  maybeOwner?: object | ((store: CronJobStorePort) => Promise<T>)
): Promise<T> {
  // 兼容 (create, fn, owner?) 与 (create, owner, fn) 两种调用形态
  const fn =
    typeof fnOrOwner === 'function'
      ? fnOrOwner
      : (maybeOwner as (store: CronJobStorePort) => Promise<T>);
  const owner = typeof fnOrOwner === 'function' ? maybeOwner : fnOrOwner;
  if (owner && typeof owner === 'object') {
    let pooled = cronJobStorePools.get(owner);
    if (!pooled) {
      const storePromise = (async () => {
        const store = await create();
        try {
          await store.init();
          return store;
        } catch (err) {
          await store.close().catch(() => {});
          throw err;
        }
      })();
      pooled = { storePromise, inUse: 0 };
      cronJobStorePools.set(owner, pooled);
      void storePromise.catch(() => {
        if (cronJobStorePools.get(owner) === pooled) {
          cronJobStorePools.delete(owner);
        }
      });
    }
    const currentPool = pooled;
    currentPool.inUse += 1;
    if (currentPool.idleTimer) {
      clearTimeout(currentPool.idleTimer);
      currentPool.idleTimer = undefined;
    }
    try {
      const store = await currentPool.storePromise;
      return await fn(store);
    } finally {
      currentPool.inUse -= 1;
      if (
        currentPool.inUse === 0 &&
        cronJobStorePools.get(owner) === currentPool
      ) {
        currentPool.idleTimer = setTimeout(() => {
          if (
            cronJobStorePools.get(owner) === currentPool &&
            currentPool.inUse === 0
          ) {
            cronJobStorePools.delete(owner);
            void currentPool.storePromise
              .then((store) => store.close())
              .catch(() => {});
          }
        }, 30_000);
        currentPool.idleTimer.unref?.();
      }
    }
  }
  const store = await create();
  // issue #2223：init 失败也必须关闭连接
  try {
    await store.init();
    return await fn(store);
  } finally {
    await store.close();
  }
}

/** 统一 CronRunLog 生命周期：init 后 try/finally close */
async function withCronRunLog<T>(
  create: () => Promise<CronRunLogPort>,
  fn: (runLog: CronRunLogPort) => Promise<T>
): Promise<T> {
  const runLog = await create();
  // issue #2223：init 失败也必须关闭连接
  try {
    await runLog.init();
    return await fn(runLog);
  } finally {
    await runLog.close();
  }
}

/** 前端 CronTask 响应格式（`jobToCronTask` 的产物） */
interface CronTaskResponse {
  id: string | undefined;
  name: string | undefined;
  expression: string;
  description: string | undefined;
  prompt: string;
  enabled: boolean;
  scheduleMode: string;
  scheduleDisplay: unknown;
  silent: boolean;
  lastRun: number | undefined;
  nextRun: number | undefined;
  lastDurationMs: number | undefined;
  lastStatus: unknown;
  lastError: unknown;
  consecutiveErrors: number;
  model: unknown;
  provider: unknown;
  /** P2-1：按 Agent 角色执行（缺省 = 纯模型） */
  agentId?: string | undefined;
  /** #2349：投递方式 local | origin，编辑回填不得丢失 */
  deliver?: string | undefined;
  status: 'running' | 'error' | 'idle';
  /** Phase 2-2：编辑回填所需完整字段 */
  schedule?: unknown;
  target?: unknown;
  updatedAt?: number;
  pausedReason?: string;
  state?: string;
  executionMode?: string;
}

/** 将 CronJob 转为前端 CronTask 响应格式 */
function jobToCronTask(job: CronJobRecord): CronTaskResponse {
  const ms = (iso: string | undefined) =>
    iso ? new Date(iso).getTime() : undefined;
  const schedule = job.schedule ?? {};
  return {
    id: job.id,
    name: job.name,
    expression:
      (schedule.expr as string | undefined) ??
      (schedule.rrule as string | undefined) ??
      '',
    description: job.prompt ?? job.name,
    prompt: job.prompt || '',
    enabled: job.enabled ?? true,
    scheduleMode: (schedule.kind as string | undefined) ?? 'cron',
    scheduleDisplay: schedule.display ?? job.scheduleDisplay,
    silent: job.silent ?? false,
    lastRun: ms(job.lastRunAt),
    nextRun: ms(job.nextRunAt),
    lastDurationMs: job.lastDurationMs as number | undefined,
    lastStatus: job.lastStatus,
    lastError: job.lastError,
    consecutiveErrors: (job.consecutiveErrors as number | undefined) ?? 0,
    model: job.model,
    provider: job.provider,
    agentId: (job.agentId as string | undefined) ?? undefined,
    deliver: (job.deliver as string | undefined) ?? 'local',
    schedule: schedule,
    target: job.target,
    executionMode: job.executionMode as string | undefined,
    updatedAt: job.updatedAt as number | undefined,
    pausedReason: job.pausedReason as string | undefined,
    state: job.state as string | undefined,
    status:
      job.state === 'running'
        ? ('running' as const)
        : job.state === 'failed'
          ? ('error' as const)
          : job.enabled !== false
            ? ('idle' as const)
            : ('idle' as const),
  };
}

// ========== Cron Handlers ==========

/**
 * 统一 404 出口（多租户 P3）：越权与不存在**同一响应**，不泄露任务存在性。
 */
function respondCronNotFound(res: http.ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Cron task not found' } }));
}

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return undefined;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** 统一错误出口：输入非法 400 / 任务不存在 404 / 调度器不可用 503；其余交 sendError */
function sendCronError(res: http.ServerResponse, err: unknown): boolean {
  const code = errorCodeOf(err);
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'cron/input-invalid') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message, code } }));
    return true;
  }
  if (code === 'cron/not-found') {
    respondCronNotFound(res);
    return true;
  }
  if (code === 'cron/unavailable') {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message, code } }));
    return true;
  }
  if (code === 'cron/conflict') {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message, code } }));
    return true;
  }
  return false;
}

/**
 * 运行日志分页视图（端口 `queryPage` 返回 `unknown`；本 handler 只读写 `entries[].jobId`，
 * 其余字段原样透传给前端）。
 */
interface CronRunLogPageView {
  entries: Array<{ jobId: string }>;
  [key: string]: unknown;
}

/**
 * 列出定时任务（已认证身份只列自己的；本地身份仍列全部）
 */
export async function handleListCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    // 多租户 P3：已认证身份只列自己的；本地身份 `canAccessCronJob` 恒真 ⇒ 仍返回全部（零变更）。
    // 在内存里过滤而非加 SQL 谓词：端口 `loadJobs()` 无过滤参数，且任务量级很小。
    const jobs = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      async (store) =>
        (await store.loadJobs()).filter((j) => canAccessCronJob(j))
    );
    const result = jobs.map((j) => jobToCronTask(j));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 创建定时任务 POST /v1/cron
 */
export async function handleCreateCron(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const rawBody = JSON.parse(body) as Record<string, unknown>;
    /** 请求体中取字符串（非字符串一律视为空 ⇒ 边界归一化） */
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    const name = str(rawBody.name);
    const expression = str(rawBody.expression);
    const description = str(rawBody.description);
    const bodyPrompt = str(rawBody.prompt);
    const { enabled, scheduleMode, silent, deliver, model, provider } = rawBody;
    const agentId = str(rawBody.agentId).trim();
    const cronExpr = (expression || str(rawBody.cron)).trim();
    const jobName = (name || bodyPrompt || cronExpr || 'Untitled').trim();
    const jobPrompt = (bodyPrompt || description || jobName).trim();
    const mode = str(scheduleMode).trim();

    const taskOps = await getCoreAPI().getTaskOpsPort();
    const service = await taskOps.createCronService();
    try {
      const job = (await service.create({
        name: jobName,
        prompt: jobPrompt,
        scheduleMode: mode || undefined,
        expression:
          mode === 'every' || mode === 'at'
            ? expression || undefined
            : cronExpr || undefined,
        rrule: str(rawBody.rrule) || undefined,
        everyValue:
          rawBody.everyValue === undefined
            ? undefined
            : (rawBody.everyValue as number | string),
        everyUnit: str(rawBody.everyUnit) || undefined,
        atHour:
          rawBody.atHour === undefined
            ? mode === 'at'
              ? '14'
              : undefined
            : (rawBody.atHour as string | number),
        atMinute:
          rawBody.atMinute === undefined
            ? mode === 'at'
              ? '00'
              : undefined
            : (rawBody.atMinute as string | number),
        atDate: str(rawBody.atDate) || undefined,
        atSecond:
          rawBody.atSecond === undefined
            ? undefined
            : (rawBody.atSecond as string | number),
        time: rawBody.time === undefined ? undefined : (rawBody.time as string),
        weekdays: Array.isArray(rawBody.weekdays)
          ? (rawBody.weekdays as number[])
          : undefined,
        dayOfMonth:
          rawBody.dayOfMonth === undefined
            ? undefined
            : (rawBody.dayOfMonth as number),
        enabled: enabled !== false,
        silent: typeof silent === 'boolean' ? silent : false,
        deliver: typeof deliver === 'string' ? deliver : undefined,
        model: typeof model === 'string' ? model : undefined,
        provider: typeof provider === 'string' ? provider : undefined,
        ...(agentId ? { agentId } : {}),
        target: (rawBody.target as never) ?? undefined,
        executionMode: str(rawBody.executionMode) || undefined,
        // 多租户 P3：归属落在创建时的请求身份（本地身份 ⇒ undefined，列保持 NULL）
        ownerKey: currentCronOwnerKey(),
      })) as CronJobRecord;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(jobToCronTask(job)));
      broadcastEvent?.('cron:created', { id: job.id });
    } finally {
      await service.close();
    }
  } catch (err) {
    if (sendCronError(res, err)) return;
    sendError(res, err);
  }
}

/**
 * 获取定时任务详情 GET /v1/cron/:cronId
 */
export async function handleGetCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const job = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    // 多租户 P3：越权与不存在同一 404（不泄露存在性）
    if (!job || !canAccessCronJob(job)) {
      respondCronNotFound(res);
      return;
    }
    const detail: Record<string, unknown> = { ...jobToCronTask(job) };
    const target = job.target as
      | { kind?: string; sessionId?: string }
      | undefined;
    if (target?.kind === 'session' && target.sessionId) {
      try {
        const core = getCoreAPI();
        if (typeof core.getSession === 'function') {
          const session = await core.getSession(target.sessionId, {
            skipMessageCounts: true,
          });
          detail.targetSession = session
            ? { exists: true, archived: session.status === 'archived' }
            : { exists: false, archived: false };
        }
      } catch {
        // @ignore-catch — 目标会话状态查询失败不阻断任务详情响应
        detail.targetSession = null;
      }
    }
    try {
      detail.historySummary = await withCronRunLog(
        () => taskOps.createCronRunLog(),
        async (runLog) => {
          const page = (await runLog.queryPage({
            jobId: cronId,
            limit: 5,
          })) as {
            entries?: unknown[];
            total?: number;
          };
          return {
            total: page.total ?? 0,
            recent: page.entries ?? [],
          };
        }
      );
    } catch {
      // @ignore-catch — 运行历史摘要失败不阻断任务详情响应
      detail.historySummary = null;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(detail));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 更新定时任务 PUT /v1/cron/:cronId
 */
export async function handleUpdateCron(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const updates = JSON.parse(body);
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const existing = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    // 多租户 P3：非归属者的更新按 404 处理（与"任务不存在"同响应）
    if (!existing || !canAccessCronJob(existing)) {
      respondCronNotFound(res);
      return;
    }

    const rawUpdates = updates as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of [
      'name',
      'expression',
      'rrule',
      'enabled',
      'silent',
      'agentId',
      'deliver',
      'model',
      'provider',
      'scheduleMode',
      'everyValue',
      'everyUnit',
      'atHour',
      'atMinute',
      'atDate',
      'atSecond',
      'workdir',
      'prompt',
      'schedule',
      'pausedReason',
      'target',
      'executionMode',
      'time',
      'weekdays',
      'dayOfMonth',
      'expectedUpdatedAt',
    ]) {
      if (rawUpdates[key] !== undefined) patch[key] = rawUpdates[key];
    }
    if (rawUpdates.description !== undefined) {
      patch.prompt = rawUpdates.description;
    }
    const service = await taskOps.createCronService();
    try {
      const updated = await service.update(cronId, patch);
      if (!updated) {
        respondCronNotFound(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(jobToCronTask(updated as unknown as CronJobRecord))
      );
      broadcastEvent?.('cron:updated', { id: cronId });
    } finally {
      await service.close();
    }
  } catch (err) {
    if (sendCronError(res, err)) return;
    sendError(res, err);
  }
}

/**
 * 删除定时任务 DELETE /v1/cron/:cronId
 */
export async function handleDeleteCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    // 多租户 P3：先校验归属再删（越权按 404，且**不会**误删他人任务）
    const job = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    if (!job || !canAccessCronJob(job)) {
      respondCronNotFound(res);
      return;
    }
    const service = await taskOps.createCronService();
    try {
      const deleted = await service.delete(cronId);
      if (!deleted) {
        respondCronNotFound(res);
        return;
      }
    } finally {
      await service.close();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));

    broadcastEvent?.('cron:deleted', { id: cronId });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 立即执行定时任务 POST /v1/cron/:cronId/run
 */
export async function handleRunCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const job = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    // 多租户 P3：非归属者的"立即执行"按 404 处理（否则可借他人作业触发执行）
    if (!job || !canAccessCronJob(job)) {
      respondCronNotFound(res);
      return;
    }

    const service = await taskOps.createCronService();
    try {
      const result = await service.runNow(cronId);
      const success =
        typeof result === 'object' &&
        result !== null &&
        'success' in result &&
        (result as { success?: unknown }).success !== false;
      const error =
        typeof result === 'object' &&
        result !== null &&
        'error' in result &&
        typeof (result as { error?: unknown }).error === 'string'
          ? (result as { error: string }).error
          : undefined;
      const code =
        typeof result === 'object' &&
        result !== null &&
        'code' in result &&
        typeof (result as { code?: unknown }).code === 'string'
          ? (result as { code: string }).code
          : undefined;
      if (
        !success &&
        code !== undefined &&
        (code === 'cron/execution-pending' ||
          code === 'cron/target-archived' ||
          code === 'cron/not-found')
      ) {
        res.writeHead(code === 'cron/not-found' ? 404 : 409, {
          'Content-Type': 'application/json',
        });
        res.end(
          JSON.stringify({
            error: { message: error ?? 'Task failed', code },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success,
          message: success
            ? `Task ${cronId} triggered`
            : (error ?? 'Task failed'),
          ...(code ? { code } : {}),
          result,
        })
      );
      broadcastEvent?.('cron:run', { id: cronId });
    } finally {
      await service.close();
    }
  } catch (err) {
    if (sendCronError(res, err)) return;
    sendError(res, err);
  }
}

/** 暂停任务 POST /v1/cron/:id/pause */
export async function handlePauseCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const existing = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    if (!existing || !canAccessCronJob(existing)) {
      respondCronNotFound(res);
      return;
    }
    const service = await taskOps.createCronService();
    try {
      const updated = await service.pause(cronId);
      if (!updated) {
        respondCronNotFound(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(updated));
      broadcastEvent?.('cron:paused', { id: cronId });
    } finally {
      await service.close();
    }
  } catch (err) {
    if (sendCronError(res, err)) return;
    sendError(res, err);
  }
}

/** 恢复任务 POST /v1/cron/:id/resume */
export async function handleResumeCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const existing = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    if (!existing || !canAccessCronJob(existing)) {
      respondCronNotFound(res);
      return;
    }
    const service = await taskOps.createCronService();
    try {
      const updated = await service.resume(cronId);
      if (!updated) {
        respondCronNotFound(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(updated));
      broadcastEvent?.('cron:resumed', { id: cronId });
    } finally {
      await service.close();
    }
  } catch (err) {
    if (sendCronError(res, err)) return;
    sendError(res, err);
  }
}

/**
 * 调度预览 POST /v1/cron/preview
 * 仅校验调度并按应用时区计算下次运行时间，不落库。
 */
export async function handlePreviewCron(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const raw =
      body.length > 0 ? (JSON.parse(body) as Record<string, unknown>) : {};
    const asString = (value: unknown): string | undefined =>
      typeof value === 'string' ? value : undefined;
    const mode = asString(raw.scheduleMode);
    const normalized = normalizeCronSchedule({
      scheduleMode: mode || undefined,
      expression: asString(raw.expression) || undefined,
      rrule: asString(raw.rrule) || undefined,
      everyValue:
        raw.everyValue === undefined
          ? undefined
          : (raw.everyValue as number | string),
      everyUnit: asString(raw.everyUnit) || undefined,
      atHour:
        raw.atHour === undefined
          ? mode === 'at'
            ? '14'
            : undefined
          : (raw.atHour as string | number),
      atMinute:
        raw.atMinute === undefined
          ? mode === 'at'
            ? '00'
            : undefined
          : (raw.atMinute as string | number),
      atDate: asString(raw.atDate) || undefined,
      atSecond:
        raw.atSecond === undefined
          ? undefined
          : (raw.atSecond as string | number),
      time: raw.time === undefined ? undefined : (raw.time as string),
      weekdays: Array.isArray(raw.weekdays)
        ? (raw.weekdays as number[])
        : undefined,
      dayOfMonth:
        raw.dayOfMonth === undefined ? undefined : (raw.dayOfMonth as number),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        schedule: normalized.schedule,
        nextRunAt: normalized.nextRunAt,
      })
    );
  } catch (err) {
    if (sendCronError(res, err)) return;
    sendError(res, err);
  }
}

/** 投递间隔限制查询 GET /v1/cron/limits */
export async function handleCronLimits(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  let limits: CronDeliveryLimits = DEFAULT_CRON_DELIVERY_LIMITS;
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const status = (await taskOps.getCronSchedulerStatus()) as {
      deliveryLimits?: CronDeliveryLimits;
    } | null;
    if (status?.deliveryLimits) limits = status.deliveryLimits;
  } catch {
    // @ignore-catch — 调度器未启动/状态不可用时回退默认投递限制
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(limits));
}

/**
 * Cron 调度器状态查询 GET /v1/cron/status
 */
export async function handleCronStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const status = await taskOps.getCronSchedulerStatus();

    if (currentCronOwnerKey() !== undefined) {
      // 多租户：已认证身份只统计自己的任务；全局 deliveryQueue/catchUpSkipped/tickDeferred 不返回
      const jobs = await withCronJobStore(
        () => taskOps.createCronJobStore(),
        taskOps as unknown as object,
        async (store) =>
          (await store.loadJobs()).filter((j) => canAccessCronJob(j))
      );
      let activeJobs = 0;
      let pausedJobs = 0;
      let completedJobs = 0;
      let failedJobs = 0;
      let queuedJobs = 0;
      const nowMs = Date.now();
      let nextWakeAt: number | undefined;
      for (const job of jobs) {
        if (job.enabled !== false && job.state === CRON_JOB_STATE.running) {
          activeJobs++;
        }
        if (job.state === CRON_JOB_STATE.paused) pausedJobs++;
        else if (job.state === CRON_JOB_STATE.completed) completedJobs++;
        else if (job.state === CRON_JOB_STATE.failed) failedJobs++;
        if (
          job.enabled === false ||
          job.state !== CRON_JOB_STATE.scheduled ||
          !job.nextRunAt
        ) {
          continue;
        }
        const ms = new Date(job.nextRunAt).getTime();
        if (Number.isFinite(ms) && ms <= nowMs) {
          queuedJobs++;
        } else if (
          Number.isFinite(ms) &&
          (nextWakeAt === undefined || ms < nextWakeAt)
        ) {
          nextWakeAt = ms;
        }
      }
      const runtime = status as {
        running?: boolean;
        lastTickAt?: number;
        uptimeMs?: number;
        deliveryLimits?: CronDeliveryLimits;
        tick?: unknown;
      } | null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          running: runtime?.running ?? false,
          lastTickAt: runtime?.lastTickAt,
          activeJobs,
          totalJobs: jobs.length,
          pausedJobs,
          completedJobs,
          failedJobs,
          queuedJobs,
          deliveryLimits:
            runtime?.deliveryLimits ?? DEFAULT_CRON_DELIVERY_LIMITS,
          ...(runtime?.tick !== undefined ? { tick: runtime.tick } : {}),
          nextWakeAt,
          uptimeMs: runtime?.uptimeMs ?? process.uptime() * 1000,
        })
      );
      return;
    }

    if (status) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status));
    } else {
      // 调度器未启动，回退到静态查询
      const { stats, jobs } = await withCronJobStore(
        () => taskOps.createCronJobStore(),
        taskOps as unknown as object,
        async (store) => ({
          stats: await store.getStats(),
          jobs: await store.loadJobs(),
        })
      );
      let activeJobs = 0;
      const nowMs = Date.now();
      let nextWakeAt: number | undefined;
      for (const job of jobs) {
        if (job.enabled !== false && job.state === 'running') activeJobs++;
        if (
          job.enabled === false ||
          job.state !== CRON_JOB_STATE.scheduled ||
          !job.nextRunAt
        ) {
          continue;
        }
        const ms = new Date(job.nextRunAt).getTime();
        if (
          Number.isFinite(ms) &&
          ms > nowMs &&
          (nextWakeAt === undefined || ms < nextWakeAt)
        ) {
          nextWakeAt = ms;
        }
      }

      let deliveryQueue:
        | {
            pending: number;
            processing: number;
            completed: number;
            failed: number;
            total: number;
          }
        | undefined;
      try {
        if (typeof taskOps.createCronDeliveryQueue === 'function') {
          const queue = await taskOps.createCronDeliveryQueue();
          await queue.init();
          try {
            deliveryQueue = await queue.getStats();
          } finally {
            await queue.close();
          }
        }
      } catch (queueErr) {
        handleError(queueErr, {
          module: 'http:cron',
          action: 'statusDeliveryQueueStats',
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          running: false,
          lastTickAt: undefined,
          activeJobs,
          totalJobs: stats.total,
          pausedJobs: stats.paused,
          completedJobs: stats.completed,
          failedJobs: stats.failed,
          queuedJobs: 0,
          ...(deliveryQueue ? { deliveryQueue } : {}),
          nextWakeAt,
          uptimeMs: process.uptime() * 1000,
        })
      );
    }
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * Cron 运行日志查询 GET /v1/cron/runs?jobId=&limit=&offset=&status=
 */
export async function handleCronRuns(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<void> {
  try {
    const urlObj = new URL(
      url,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const jobId = urlObj.searchParams.get('jobId') || undefined;
    const limit = parseInt(urlObj.searchParams.get('limit') || '50', 10);
    const offset = parseInt(urlObj.searchParams.get('offset') || '0', 10);
    const status = (urlObj.searchParams.get('status') || undefined) as
      | 'ok'
      | 'failed'
      | undefined;

    const taskOps = await getCoreAPI().getTaskOpsPort();
    await withCronRunLog(
      () => taskOps.createCronRunLog(),
      async (runLog) => {
        let page: CronRunLogPageView;
        if (currentCronOwnerKey() !== undefined) {
          // 多租户 P3：运行日志正文可能含作业输出 ⇒ 已认证身份只查自己的作业，
          // 分页 total/offset/hasMore 与过滤后的结果集同口径（不再事后裁剪 entries）。
          const ownedIds = await withCronJobStore(
            () => taskOps.createCronJobStore(),
            taskOps as unknown as object,
            async (jobStore) =>
              (await jobStore.loadJobs())
                .filter((j) => canAccessCronJob(j))
                .map((j) => j.id)
                .filter((id): id is string => typeof id === 'string')
          );
          page = (await runLog.queryPage({
            jobId,
            jobIds: ownedIds,
            limit,
            offset,
            status,
          })) as CronRunLogPageView;
        } else {
          page = (await runLog.queryPage({
            jobId,
            limit,
            offset,
            status,
          })) as CronRunLogPageView;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(page));
      }
    );
  } catch (err) {
    sendError(res, err);
  }
}

/** 单任务运行历史 GET /v1/cron/:id/history */
export async function handleCronJobHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cronId: string,
  url: string
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const job = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      (store) => store.getJob(cronId)
    );
    if (!job || !canAccessCronJob(job)) {
      respondCronNotFound(res);
      return;
    }

    const urlObj = new URL(
      url,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const limit = parseInt(urlObj.searchParams.get('limit') || '50', 10);
    const offset = parseInt(urlObj.searchParams.get('offset') || '0', 10);
    const status = (urlObj.searchParams.get('status') || undefined) as
      | 'ok'
      | 'failed'
      | undefined;

    await withCronRunLog(
      () => taskOps.createCronRunLog(),
      async (runLog) => {
        const page = await runLog.queryPage({
          jobId: cronId,
          limit,
          offset,
          status,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(page));
      }
    );
  } catch (err) {
    sendError(res, err);
  }
}

/** 批量清理已结束任务 DELETE /v1/cron/ended */
export async function handleDeleteEndedCron(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const taskOps = await getCoreAPI().getTaskOpsPort();
    const ended = await withCronJobStore(
      () => taskOps.createCronJobStore(),
      taskOps as unknown as object,
      async (store) =>
        (await store.loadJobs()).filter(
          (job) =>
            job.state === CRON_JOB_STATE.completed && canAccessCronJob(job)
        )
    );

    let deleted = 0;
    if (ended.length > 0) {
      const service = await taskOps.createCronService();
      try {
        for (const job of ended) {
          if (!job.id) continue;
          // issue #2275：优先原子条件删除（仅 state=completed），避免误删期间重新启用的任务
          const atomicDelete = (
            service as unknown as {
              deleteEnded?: (id: string) => Promise<boolean>;
            }
          ).deleteEnded;
          if (typeof atomicDelete === 'function') {
            if (await atomicDelete.call(service, job.id)) deleted += 1;
          } else if (await service.delete(job.id)) {
            deleted += 1;
          }
        }
      } finally {
        await service.close();
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted }));
  } catch (err) {
    sendError(res, err);
  }
}
