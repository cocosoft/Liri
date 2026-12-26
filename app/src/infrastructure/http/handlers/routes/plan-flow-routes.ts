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

/**
 * plan-flow-routes.ts — dispatchPlanFlowRoutes
 *
 * 由 route-table.ts 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 * 保持与拆分前完全一致的匹配顺序与 handler 调用。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import {
  handleAbortPlan,
  handleCreatePlan,
  handleExecutePlan,
  handleExportPatternCatalog,
  handleGetFlow,
  handleGetPlan,
  handleGetPlanDAG,
  handleListFlows,
  handleListPlans,
  handleListPatterns,
} from '../plan-flow-handlers';
import {
  handlePdcaAudit,
  handlePdcaConfirm,
  handlePdcaDecideStep,
  handlePdcaList,
  handlePdcaMetrics,
  handlePdcaReviewStep,
  handlePdcaAbortTask,
  handlePdcaResumeTask,
  handlePdcaStart,
  handlePdcaStatus,
  handlePdcaDecisionLog,
} from '../pdca-handlers';
import {
  handleResearchStart,
  handleResearchStatus,
  handleResearchStop,
} from '../research-handlers';
import {
  handleKanbanCreate,
  handleKanbanDelete,
  handleKanbanList,
  handleKanbanMove,
  handleKanbanTaskAction,
  handleKanbanUpdate,
  type KanbanTaskAction,
} from '../kanban-handlers';

/**
 * Plans & Flows（含模式目录）段（P3-2，2026-11-16：由下方分发函数**原样外移**，
 * 匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchPlanFlowPlanRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Plans & Flows (编排) ----
  if (method === 'GET' && url === '/v1/plans') {
    await handleListPlans(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/plans') {
    await handleCreatePlan(req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/plans\/([^/]+)\/dag$/)) {
    await handleGetPlanDAG(
      req,
      res,
      url.match(/^\/v1\/plans\/([^/]+)\/dag$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/plans\/([^/]+)$/)) {
    await handleGetPlan(req, res, url.match(/^\/v1\/plans\/([^/]+)$/)![1]);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/plans\/(.+)\/execute$/)) {
    await handleExecutePlan(
      req,
      res,
      url.match(/^\/v1\/plans\/(.+)\/execute$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/plans\/(.+)\/abort$/)) {
    await handleAbortPlan(
      req,
      res,
      url.match(/^\/v1\/plans\/(.+)\/abort$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url === '/v1/flows') {
    await handleListFlows(req, res);
    return true;
  }
  // PC-6（2026-10-07）：编排模式只读目录（注册表 + 装配状态；无参数、无会话上下文）
  if (method === 'GET' && url === '/v1/patterns') {
    await handleListPatterns(req, res);
    return true;
  }
  // 2026-10-07：模式目录**静态快照**导出（POST —— 有写盘副作用；非幂等 GET）
  if (method === 'POST' && url === '/v1/patterns/export') {
    await handleExportPatternCatalog(req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/flows\/([^/]+)$/)) {
    await handleGetFlow(req, res, url.match(/^\/v1\/flows\/([^/]+)$/)![1]);
    return true;
  }
  return false;
}

/**
 * PDCA 段（含研究模式入口）（P3-2，2026-11-16：由下方分发函数**原样外移**，
 * 匹配顺序不变 —— `/v1/pdca/decisions` 仍先于任务详情）。
 * @returns true 表示已匹配并处理
 */
async function dispatchPlanFlowPdcaRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- PDCA (长程任务编排) ----
  if (method === 'POST' && url === '/v1/pdca/start') {
    await handlePdcaStart(req, res);
    return true;
  }
  // P0-3（2026-09-06）：研究模式显式入口（候选生成 + 对抗评审）
  if (method === 'POST' && url === '/v1/research/start') {
    await handleResearchStart(req, res);
    return true;
  }
  // 2026-12-02：用户中止进行中的研究编排（此前只能等它跑完）
  if (method === 'POST' && url === '/v1/research/stop') {
    await handleResearchStop(req, res);
    return true;
  }
  // 2026-12-02：刷新后恢复「进行中」判据（否则停止入口消失、任务仍在后台跑）
  if (method === 'GET' && url === '/v1/research/status') {
    await handleResearchStatus(req, res);
    return true;
  }
  // OBS（M3b-DB）：decision trace 查询端点——必须置于 /v1/pdca/:taskId 前
  if (method === 'GET' && url === '/v1/pdca/decisions') {
    await handlePdcaDecisionLog(req, res);
    return true;
  }
  // 2026-11-08：中止在飞任务（此前无任何 HTTP 入口能停掉 PDCA 循环）
  if (method === 'POST' && url.match(/^\/v1\/pdca\/([^/]+)\/abort$/)) {
    await handlePdcaAbortTask(
      req,
      res,
      url.match(/^\/v1\/pdca\/([^/]+)\/abort$/)![1]
    );
    return true;
  }
  // 2026-11-08：escalate / 崩溃遗留任务的续跑入口（⚠️ 回执里的「可 replan 续跑」）
  if (method === 'POST' && url.match(/^\/v1\/pdca\/([^/]+)\/resume$/)) {
    await handlePdcaResumeTask(
      req,
      res,
      url.match(/^\/v1\/pdca\/([^/]+)\/resume$/)![1]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/pdca\/([^/]+)$/)) {
    await handlePdcaStatus(req, res, url.match(/^\/v1\/pdca\/([^/]+)$/)![1]);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/pdca\/(.+)\/audit$/)) {
    await handlePdcaAudit(req, res, url.match(/^\/v1\/pdca\/(.+)\/audit$/)![1]);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/pdca\/(.+)\/confirm$/)) {
    await handlePdcaConfirm(
      req,
      res,
      url.match(/^\/v1\/pdca\/(.+)\/confirm$/)![1]
    );
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/pdca\/(.+)\/step\/(.+)\/review$/)
  ) {
    const m = url.match(/^\/v1\/pdca\/(.+)\/step\/(.+)\/review$/)!;
    await handlePdcaReviewStep(req, res, m[1], m[2]);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/pdca\/(.+)\/step\/(.+)\/decide$/)
  ) {
    const m = url.match(/^\/v1\/pdca\/(.+)\/step\/(.+)\/decide$/)!;
    await handlePdcaDecideStep(req, res, m[1], m[2]);
    return true;
  }
  if (method === 'POST' && url === '/v1/pdca/list') {
    await handlePdcaList(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/tasks/pdca/metrics') {
    await handlePdcaMetrics(req, res);
    return true;
  }
  return false;
}

/**
 * Kanban 段（P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchPlanFlowKanbanRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Kanban ----
  if (method === 'GET' && url === '/v1/kanban') {
    await handleKanbanList(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/kanban') {
    await handleKanbanCreate(req, res);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/kanban\/([^/]+)$/)) {
    await handleKanbanUpdate(
      req,
      res,
      url.match(/^\/v1\/kanban\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/kanban\/([^/]+)$/)) {
    await handleKanbanDelete(
      req,
      res,
      url.match(/^\/v1\/kanban\/([^/]+)$/)![1]
    );
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/kanban\/([^/]+)\/move$/)) {
    await handleKanbanMove(
      req,
      res,
      url.match(/^\/v1\/kanban\/([^/]+)\/move$/)![1]
    );
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/kanban\/([^/]+)\/(claim|complete|release|reopen)$/)
  ) {
    const match = url.match(
      /^\/v1\/kanban\/([^/]+)\/(claim|complete|release|reopen)$/
    )!;
    await handleKanbanTaskAction(
      req,
      res,
      match[1],
      match[2] as KanbanTaskAction
    );
    return true;
  }
  return false;
}

/**
 * dispatchPlanFlowRoutes — plan-flow-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchPlanFlowRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  _broadcastEvent: (event: string, data: unknown) => void,
  _handlerCtx: HandlerCtx
): Promise<boolean> {
  // P3-2（2026-11-16）：三段原样外移，调用顺序与匹配顺序一致
  if (await dispatchPlanFlowPlanRoutes(req, res, url)) return true;
  if (await dispatchPlanFlowPdcaRoutes(req, res, url)) return true;
  if (await dispatchPlanFlowKanbanRoutes(req, res, url)) return true;
  return false;
}
