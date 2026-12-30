/**
 * Cron 状态/运行日志/历史 handler（P2 切片 8 / issue #1388 自 cron-handlers.ts 抽出）
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { sendError } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { CRON_JOB_STATE } from '@openliri/tasks/cron/types';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import {
  canAccessCronJob,
  currentCronOwnerKey,
} from '@openliri/infra/utils/cronOwnership';
/**
 * 统一 404 出口（多租户 P3）：越权与不存在**同一响应**，不泄露任务存在性。
 */
export function respondCronNotFound(res: http.ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Cron task not found' } }));
}

/**
 * 运行日志分页视图（端口 `queryPage` 返回 `unknown`；本 handler 只读写 `entries[].jobId`，
 * 其余字段原样透传给前端）。
 */
export interface CronRunLogPageView {
  entries: Array<{ jobId: string }>;
  [key: string]: unknown;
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

    if (status) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status));
    } else {
      // 调度器未启动，回退到静态查询
      const store = await taskOps.createCronJobStore();
      await store.init();
      const stats = await store.getStats();
      const jobs = await store.loadJobs();
      let activeJobs = 0;
      let queuedJobs = 0;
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
        if (Number.isFinite(ms) && ms <= nowMs) {
          queuedJobs++;
        } else if (
          Number.isFinite(ms) &&
          (nextWakeAt === undefined || ms < nextWakeAt)
        ) {
          nextWakeAt = ms;
        }
      }
      await store.close();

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
          deliveryQueue = await queue.getStats();
          await queue.close();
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
          queuedJobs,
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
    const runLog = await taskOps.createCronRunLog();
    await runLog.init();

    try {
      let page: CronRunLogPageView;
      if (currentCronOwnerKey() !== undefined) {
        // 多租户 P3：运行日志正文可能含作业输出 ⇒ 已认证身份只查自己的作业，
        // 分页 total/offset/hasMore 与过滤后的结果集同口径（不再事后裁剪 entries）。
        const jobStore = await taskOps.createCronJobStore();
        await jobStore.init();
        const ownedIds = (await jobStore.loadJobs())
          .filter((j) => canAccessCronJob(j))
          .map((j) => j.id)
          .filter((id): id is string => typeof id === 'string');
        await jobStore.close();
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
    } finally {
      await runLog.close();
    }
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
    const jobStore = await taskOps.createCronJobStore();
    await jobStore.init();
    const job = await jobStore.getJob(cronId);
    await jobStore.close();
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

    const runLog = await taskOps.createCronRunLog();
    await runLog.init();
    try {
      const page = await runLog.queryPage({
        jobId: cronId,
        limit,
        offset,
        status,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(page));
    } finally {
      await runLog.close();
    }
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
    const store = await taskOps.createCronJobStore();
    await store.init();
    const ended = (await store.loadJobs()).filter(
      (job) => job.state === CRON_JOB_STATE.completed && canAccessCronJob(job)
    );
    await store.close();

    let deleted = 0;
    if (ended.length > 0) {
      const service = await taskOps.createCronService();
      try {
        for (const job of ended) {
          if (job.id && (await service.delete(job.id))) deleted += 1;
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
