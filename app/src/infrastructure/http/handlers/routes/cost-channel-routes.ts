import {
  handleBuddyInteract,
  handleGetBackgroundStatus,
  handleGetBuddy,
  handleGetBuddyStats,
  handleGetDreamLogs,
  handleUpdateBuddyCompanion,
} from '../buddy-handlers';
import {
  handleGetAutonomyStatus,
  handleGetCockpit,
  handleGetCockpitHistory,
  handleTakeoverCockpitItem,
  handleTriggerAutonomyProject,
} from '../cockpit-handlers';
import {
  handleEstimateTurnCost,
  handleGetDailyBudget,
  handleGetDailyBudgetSuspends,
  handleResetDailyBudget,
  handleClearDailyBudgetRelief,
  handleSetDailyBudgetKillSwitch,
  handleSetDailyBudgetRelief,
  handleUpdateDailyBudget,
} from '../daily-budget-handlers';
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
 * cost-channel-routes.ts — 领域路由**组合根**
 *
 * 由 `route-table.ts` 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 *
 * **2026-10-20 再拆分**：本函数圈复杂度实测 **99**（`lint:complexity` 阈值 100 的临界），
 * 再并入任何分支都会触顶 ⇒ 按领域拆成子派发（每个子派发各自可测、各自复杂度 < 40）：
 *   - `cost-usage-routes`（工作空间成本 + 统一用量成本 + 遗留 301）
 *   - `daily-budget-routes`（R16/D3 + D-b 放行）
 *   - `workspace-item-routes`（条目检索 / 评审）
 *   - `buddy-routes`（伙伴 + 后台状态）
 *   - `cron-routes`（定时任务）
 *   - `channel-surface-routes`（通道面 + 插件 + WeChat CLI）
 *
 * **契约**：调用顺序即匹配顺序，与拆分前**逐字一致**；本文件只做顺序编排，不含业务分支。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import type { RouteDispatchArgs } from './route-dispatch-types';
import {
  dispatchCostUsageRoutes,
  dispatchLegacyCostRedirects,
} from './cost-usage-routes';
import { dispatchWorkspaceItemRoutes } from './workspace-item-routes';
// P39-b-2：驾驶舱只读聚合（/v1/cockpit）
import { dispatchCronRoutes } from './cron-routes';
import { dispatchChannelSurfaceRoutes } from './channel-surface-routes';
import { handleGatewayOutboundStream } from '../gateway-outbound-stream';

/**
 * dispatchCostChannelRoutes — cost-channel-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchCostChannelRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const args: RouteDispatchArgs = {
    req,
    res,
    method: req.method || 'GET',
    url,
    handlerCtx,
    broadcastEvent,
  };

  // 顺序即语义（与拆分前一致）：
  // 成本/用量 → 日预算 → 遗留 301 → 工作空间条目 → Buddy → Cron
  // → Gateway 出站流 → 通道面
  if (await dispatchCostUsageRoutes(args)) return true;
  if (await dispatchDailyBudgetRoutes(args)) return true;
  if (await dispatchLegacyCostRedirects(args)) return true;
  if (await dispatchCockpitRoutes(args)) return true;
  if (await dispatchWorkspaceItemRoutes(args)) return true;
  if (await dispatchBuddyRoutes(args)) return true;
  if (await dispatchCronRoutes(args)) return true;

  // ---- Gateway outbound stream（U-15：四原语投影统一出站订阅面）----
  if (args.method === 'GET' && url === '/v1/gateway/outbound/stream') {
    await handleGatewayOutboundStream(req, res);
    return true;
  }

  if (await dispatchChannelSurfaceRoutes(args)) return true;
  return false;
}

/**
 * buddy-routes.ts — 伙伴（Buddy）与后台任务状态（自 `cost-channel-routes.ts` 拆出，2026-10-20）
 */

/** Buddy 只读端点 + 交互端点 + 后台任务状态 */
export async function dispatchBuddyRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url, handlerCtx } = args;

  if (method === 'GET' && url === '/v1/buddy/companion') {
    await handleGetBuddy(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/buddy/interact') {
    await handleBuddyInteract(handlerCtx, req, res);
    return true;
  }
  if (method === 'PATCH' && url === '/v1/buddy/companion') {
    await handleUpdateBuddyCompanion(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/buddy/stats') {
    await handleGetBuddyStats(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/buddy/dreams') {
    await handleGetDreamLogs(handlerCtx, req, res);
    return true;
  }
  // 后台任务运行状况（Dream 记忆整理 + Buddy 成长）
  if (method === 'GET' && url === '/v1/background/status') {
    await handleGetBackgroundStatus(handlerCtx, req, res);
    return true;
  }
  return false;
}

/**
 * cockpit-routes.ts — 驾驶舱只读聚合（P39-b-2，2026-11-02）
 *
 * GET  /v1/cockpit
 * GET  /v1/cockpit/:id/history
 * POST /v1/cockpit/:id/takeover
 * GET  /v1/autonomy/status          （2026-11-03 P1：自主执行运行态）
 */

export async function dispatchCockpitRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { res, method, url } = args;

  if (method === 'GET' && url === '/v1/cockpit') {
    await handleGetCockpit(res);
    return true;
  }

  // 2026-11-03 P1：自主执行运行态（与驾驶舱同属"运行状况"观测面）
  if (method === 'GET' && url === '/v1/autonomy/status') {
    await handleGetAutonomyStatus(res);
    return true;
  }

  // O1-2：人类显式触发单项目立即运行（human 优先槽位）
  const autonomyRun = url.match(/^\/v1\/autonomy\/projects\/([^/]+)\/run$/);
  if (method === 'POST' && autonomyRun) {
    await handleTriggerAutonomyProject(res, decodeURIComponent(autonomyRun[1]));
    return true;
  }

  const history = url.match(/^\/v1\/cockpit\/([^/]+)\/history$/);
  if (method === 'GET' && history) {
    await handleGetCockpitHistory(res, decodeURIComponent(history[1]));
    return true;
  }

  const takeover = url.match(/^\/v1\/cockpit\/([^/]+)\/takeover$/);
  if (method === 'POST' && takeover) {
    await handleTakeoverCockpitItem(res, decodeURIComponent(takeover[1]));
    return true;
  }

  return false;
}

/**
 * daily-budget-routes.ts — 日 Token / USD 预算子派发（自 `cost-channel-routes.ts` 迁出，2026-10-20）
 *
 * R16/D3 既有端点 + **D-b 放行**（/A2 挂起清单）。
 * 精确路径，调用点置于工作空间/渠道通配正则之前，避免被更宽的正则吞掉。
 */

/** 日预算：只读查询 / 更新 / 重置 / 熔断 / 放行 / 撤销放行 */
export async function dispatchDailyBudgetRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url, broadcastEvent } = args;

  // G-04（2026-10-19）：**只读**成本折算估算器（同源取价链；前端禁止自算）。
  // 查询串（`?model=…&usd=…`）是正常调用形态 ⇒ 必须按前缀匹配，不能用 `===` 精确等值。
  if (
    method === 'GET' &&
    (url === '/v1/cost/estimate-turn' ||
      url.startsWith('/v1/cost/estimate-turn?'))
  ) {
    await handleEstimateTurnCost(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/cost/daily-budget') {
    await handleGetDailyBudget(res);
    return true;
  }
  // A2（2026-10-12）：**只读**挂起清单（预算挂起续跑可见性）—— 不受开关门控。
  if (method === 'GET' && url === '/v1/cost/daily-budget/suspend') {
    await handleGetDailyBudgetSuspends(res);
    return true;
  }
  if (method === 'PUT' && url === '/v1/cost/daily-budget') {
    await handleUpdateDailyBudget(req, res, broadcastEvent);
    return true;
  }
  if (method === 'POST' && url === '/v1/cost/daily-budget/reset') {
    await handleResetDailyBudget(res, broadcastEvent);
    return true;
  }
  if (method === 'POST' && url === '/v1/cost/daily-budget/kill-switch') {
    await handleSetDailyBudgetKillSwitch(req, res, broadcastEvent);
    return true;
  }
  // D-b（2026-10-11）：放行（临时提额 / 单次豁免 / 当日解除）—— Spec §5-B
  if (method === 'POST' && url === '/v1/cost/daily-budget/relief') {
    await handleSetDailyBudgetRelief(req, res, broadcastEvent);
    return true;
  }
  // D-b 对称回路（2026-10-12）：**撤销放行**（清全部在途放行、恢复配置上限；
  // 保留今日用量 —— 与 `POST /reset` 的"用量归零"互不相同）
  if (method === 'DELETE' && url === '/v1/cost/daily-budget/relief') {
    await handleClearDailyBudgetRelief(res, broadcastEvent);
    return true;
  }
  return false;
}
