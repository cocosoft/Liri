/**
 * cron-routes.ts — 定时任务（Cron）子派发（自 `cost-channel-routes.ts` 拆出，2026-10-20）
 *
 * ⚠️ 匹配顺序不可调换：`/v1/cron/status` 与 `/v1/cron/runs` 必须**先于** `/v1/cron/(.+)`，
 * 否则会被 `:id` 通配吞掉（拆分前注释同口径）。
 */
import type { RouteDispatchArgs } from './route-dispatch-types';
import {
  handleCreateCron,
  handleCronJobHistory,
  handleCronLimits,
  handleCronRuns,
  handleCronStatus,
  handleDeleteCron,
  handleDeleteEndedCron,
  handleGetCron,
  handleListCron,
  handlePauseCron,
  handlePreviewCron,
  handleResumeCron,
  handleRunCron,
  handleUpdateCron,
} from '../cron-handlers';

/** Cron 增删改查 + 立即执行 */
export async function dispatchCronRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url, broadcastEvent } = args;

  if (method === 'GET' && url === '/v1/cron') {
    await handleListCron(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/cron') {
    await handleCreateCron(req, res, (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }
  // 精确路由必须在正则捕获之前，避免 /status 被 /:id 拦截
  if (method === 'GET' && url === '/v1/cron/status') {
    await handleCronStatus(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/cron/runs')) {
    await handleCronRuns(req, res, url);
    return true;
  }
  if (method === 'GET' && url === '/v1/cron/limits') {
    await handleCronLimits(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/cron/preview') {
    await handlePreviewCron(req, res);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/cron/ended') {
    await handleDeleteEndedCron(req, res);
    return true;
  }
  const history = url.match(/^\/v1\/cron\/(.+)\/history(?:\?.*)?$/);
  if (method === 'GET' && history) {
    await handleCronJobHistory(req, res, history[1], url);
    return true;
  }
  const pause = url.match(/^\/v1\/cron\/(.+)\/pause$/);
  if (method === 'POST' && pause) {
    await handlePauseCron(req, res, pause[1], (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }
  const resume = url.match(/^\/v1\/cron\/(.+)\/resume$/);
  if (method === 'POST' && resume) {
    await handleResumeCron(req, res, resume[1], (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }

  const byId = url.match(/^\/v1\/cron\/(.+)$/);
  if (byId) {
    if (method === 'GET') {
      await handleGetCron(req, res, byId[1]);
      return true;
    }
    if (method === 'PUT') {
      await handleUpdateCron(req, res, byId[1], (event, data) =>
        broadcastEvent(event, data)
      );
      return true;
    }
    if (method === 'DELETE') {
      await handleDeleteCron(req, res, byId[1], (event, data) =>
        broadcastEvent(event, data)
      );
      return true;
    }
  }

  const run = url.match(/^\/v1\/cron\/(.+)\/run$/);
  if (method === 'POST' && run) {
    await handleRunCron(req, res, run[1], (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }

  return false;
}
