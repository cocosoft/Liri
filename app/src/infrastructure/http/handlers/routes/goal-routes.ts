/**
 * goal-routes.ts — dispatchGoalRoutes
 *
 * 长程任务**目标（Goal）**入口（M-6 接线，2026-09-22）：
 * - `POST /v1/goals` 创建目标（body：`{ objective, sessionId?, tokenBudget?, id? }`）
 * - `GET  /v1/goals` 列出目标（`?sessionId=` 按会话；`?active=1` 仅未终结）
 * - `PATCH /v1/goals/{id}` 更新目标字段，或 body `{ status: 'cancelled' }` 取消（终态收敛）
 * - `DELETE /v1/goals/{id}` / `POST /v1/goals/{id}/cancel` 取消目标（幂等）
 *
 * 为什么需要：`TaskGoalStore`（M-6）落地后**没有创建入口** ⇒ 真实会话无法产生目标，
 * §15.11（批次收口落状态）与 §15.12（用量记账 / 触顶收尾）永远不会被触发。
 *
 * 契约（见 `.trae/docs/api-spec.md`）：
 * - `objective` 必填（trim 非空）⇒ 空则 **400**；
 * - `tokenBudget` 可选，必须为**正有限数** ⇒ 否则 **400**；
 * - `sessionId` 可选，若提供须符合会话 id 白名单格式 ⇒ 否则 **400**；
 * - `id` 可选，若已存在 ⇒ **409**（不静默覆盖既有目标）。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import {
  json,
  readBody,
  sendError,
  isValidSessionIdFormat,
} from '../handler-utils';
// C1（2026-09-30 D-104，`tasks` 域 P4）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import { TASK_GOAL_STATUS_CANCELLED } from '@openliri/service/runtime/api/taskOpsPorts';

/** 解析并校验创建目标的请求体（返回 null 表示已写出错误响应） */
function parseCreateBody(
  raw: string,
  res: http.ServerResponse
): {
  objective: string;
  sessionId?: string;
  tokenBudget?: number;
  id?: string;
} | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    json(res, 400, { error: { message: '请求体不是合法 JSON' } });
    return null;
  }

  const objective =
    typeof body['objective'] === 'string' ? body['objective'].trim() : '';
  if (!objective) {
    json(res, 400, { error: { message: 'objective 必填且不能为空' } });
    return null;
  }

  const sessionId =
    typeof body['sessionId'] === 'string' ? body['sessionId'] : undefined;
  if (sessionId !== undefined && !isValidSessionIdFormat(sessionId)) {
    json(res, 400, { error: { message: 'sessionId 格式非法' } });
    return null;
  }

  const id = typeof body['id'] === 'string' ? body['id'] : undefined;

  let tokenBudget: number | undefined;
  if (body['tokenBudget'] !== undefined && body['tokenBudget'] !== null) {
    const raw = body['tokenBudget'];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      json(res, 400, {
        error: { message: 'tokenBudget 必须为正有限数' },
      });
      return null;
    }
    tokenBudget = raw;
  }

  return { objective, sessionId, tokenBudget, id };
}

async function handleCreateGoal(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const parsed = parseCreateBody(await readBody(req), res);
  if (!parsed) return;

  const taskOps = await getCoreAPI().getTaskOpsPort();
  if (parsed.id) {
    const existing = await taskOps.getTaskGoal(parsed.id);
    if (existing) {
      json(res, 409, {
        error: { message: `目标 ${parsed.id} 已存在（不覆盖既有目标）` },
      });
      return;
    }
  }

  const goal = await taskOps.createTaskGoal({
    objective: parsed.objective,
    sessionId: parsed.sessionId,
    tokenBudget: parsed.tokenBudget,
    id: parsed.id,
  });
  // B2-2（2026-09-23）：目标生命周期事件族的第一条 —— 创建成功后落 `goal/created`。
  // 目标无归属会话（`sessionId` 缺省）⇒ **不产事件**（会话事件无处可落，不硬凑）。
  await taskOps.emitGoalCreated({
    goalId: goal.id,
    objective: goal.objective,
    sessionId: goal.sessionId,
    tokenBudget: goal.tokenBudget,
  });
  json(res, 201, { goal });
}

/**
 * `GET /v1/goals?sessionId=<id>&active=1`
 *
 * - 给了 `sessionId` ⇒ 该会话的目标（`active=1` 时只回未终结）；
 * - 未给 `sessionId` ⇒ **仅允许 `active=1`**（避免无界全表扫描；全量列表不是本接口的用途）。
 *
 * **查询串必须从 `req.url` 取**：`LocalHTTPService` 传给 `dispatchRoute` 的 `url`
 * 已 `split('?')[0]` 去掉查询串（`LocalHTTPService.ts:380`）⇒ 依赖它会让
 * `?sessionId=` / `?active=1` 在生产**静默失效**。既有同款写法见
 * `agent-control-handlers.ts:99`（该处注释已明确"不依赖传入的 url"）。
 */
async function handleListGoals(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const params = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE).searchParams;
  const sessionId = params.get('sessionId') ?? undefined;
  const activeOnly = params.get('active') === '1';

  if (sessionId !== undefined && !isValidSessionIdFormat(sessionId)) {
    json(res, 400, { error: { message: 'sessionId 格式非法' } });
    return;
  }
  if (sessionId === undefined && !activeOnly) {
    json(res, 400, {
      error: {
        message: '需提供 sessionId，或使用 active=1 仅查询未终结目标',
      },
    });
    return;
  }

  const taskOps = await getCoreAPI().getTaskOpsPort();
  const goals = activeOnly
    ? await taskOps.listActiveTaskGoals(sessionId)
    : await taskOps.listTaskGoalsBySession(sessionId as string);
  json(res, 200, { goals, count: goals.length });
}

/**
 * 取消目标（`DELETE /v1/goals/{id}` / `POST /v1/goals/{id}/cancel` / PATCH status）。
 *
 * 终态收敛契约：
 * - 不存在 ⇒ **404**；
 * - 已是 `cancelled` ⇒ **200** 幂等返回（不重复落事件）；
 * - 已是其它终态 ⇒ **409**（终态不可改写）；
 * - 成功迁移 ⇒ 写库（`markStatusChanged`，经状态机 + 终态守卫）后成对落
 *   `goal/status_changed{from,to:'cancelled',reason:'manual'}`，返回 200 + `{ goal }`。
 */
async function handleCancelGoal(
  res: http.ServerResponse,
  goalId: string
): Promise<void> {
  const taskOps = await getCoreAPI().getTaskOpsPort();
  const before = await taskOps.getTaskGoal(goalId);
  if (!before) {
    json(res, 404, { error: { message: `目标 ${goalId} 不存在` } });
    return;
  }
  if (before.status === TASK_GOAL_STATUS_CANCELLED) {
    json(res, 200, { goal: before });
    return;
  }
  if (await taskOps.isTerminalGoalStatus(before.status)) {
    json(res, 409, {
      error: {
        message: `目标 ${goalId} 已是终态（${before.status}），不可取消`,
      },
    });
    return;
  }

  const changed = await taskOps.markTaskGoalStatusChanged(
    goalId,
    TASK_GOAL_STATUS_CANCELLED,
    'manual'
  );
  if (!changed) {
    json(res, 409, {
      error: { message: `目标 ${goalId} 状态已变化，取消未生效` },
    });
    return;
  }
  const updated = (await taskOps.getTaskGoal(goalId)) ?? before;
  await taskOps.emitGoalStatusChanged({
    sessionId: updated.sessionId,
    goalId,
    from: before.status,
    to: TASK_GOAL_STATUS_CANCELLED,
    reason: 'manual',
    tokensUsed: updated.tokensUsed ?? 0,
    ...(updated.tokenBudget !== undefined
      ? { tokenBudget: updated.tokenBudget }
      : {}),
    ...(updated.noProgressStreak !== undefined
      ? { noProgressStreak: updated.noProgressStreak }
      : {}),
  });
  json(res, 200, { goal: updated });
}

/**
 * `PATCH /v1/goals/{id}`（B2-2 / X4，2026-09-23）
 *
 * 用途：给 `objective_updated` 模板（§5.3.2）与 `goal/updated` 事件（§4.1）提供**真实来源** ——
 * 此前只有 POST/GET ⇒ "更新目标"无入口，`updated` 事件永远不会有生产者。
 *
 * 契约（`.trae/docs/api-spec.md` §3.8.1）：
 * - body `{ objective?: string（trim 非空）, tokenBudget?: number（正有限数） }`，
 *   至少一项 ⇒ 否则 **400**；
 * - 目标不存在 ⇒ **404**；**已是终态 ⇒ 409**（终态不可改写，`project_rules.md §1.1` 同源口径）；
 * - 成功 ⇒ **200** + `{ goal }`；**只列真实变更项**落 `goal/updated`，并写
 *   `updated_reason = 'manual'`（下次 idle 续接据此改用 `objective_updated` 模板）；
 * - 无实际变更（值与现状相同）⇒ 200 但**不写库、不产事件**（不谎报"更新了"）。
 */
async function handlePatchGoal(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  goalId: string
): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  } catch {
    json(res, 400, { error: { message: '请求体不是合法 JSON' } });
    return;
  }

  const hasObjective = body['objective'] !== undefined;
  const hasBudget = body['tokenBudget'] !== undefined;
  const hasStatus = body['status'] !== undefined;
  if (hasStatus) {
    if (hasObjective || hasBudget) {
      json(res, 400, {
        error: { message: 'status 不能与 objective / tokenBudget 同时提交' },
      });
      return;
    }
    if (body['status'] !== TASK_GOAL_STATUS_CANCELLED) {
      json(res, 400, { error: { message: 'status 仅支持 cancelled' } });
      return;
    }
    await handleCancelGoal(res, goalId);
    return;
  }
  if (!hasObjective && !hasBudget) {
    json(res, 400, {
      error: { message: '至少需提供 objective 或 tokenBudget 之一' },
    });
    return;
  }

  let objective: string | undefined;
  if (hasObjective) {
    objective =
      typeof body['objective'] === 'string' ? body['objective'].trim() : '';
    if (!objective) {
      json(res, 400, { error: { message: 'objective 不能为空' } });
      return;
    }
  }
  let tokenBudget: number | undefined;
  if (hasBudget) {
    const raw = body['tokenBudget'];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      json(res, 400, { error: { message: 'tokenBudget 必须为正有限数' } });
      return;
    }
    tokenBudget = raw;
  }

  const taskOps = await getCoreAPI().getTaskOpsPort();
  const before = await taskOps.getTaskGoal(goalId);
  if (!before) {
    json(res, 404, { error: { message: `目标 ${goalId} 不存在` } });
    return;
  }
  if (await taskOps.isTerminalGoalStatus(before.status)) {
    json(res, 409, {
      error: {
        message: `目标 ${goalId} 已是终态（${before.status}），不可改写`,
      },
    });
    return;
  }

  // **只列真实变更项**（值未变 ⇒ 不算变更，不写库、不产事件）
  const changes: { objective?: string; tokenBudget?: number } = {};
  if (objective !== undefined && objective !== before.objective) {
    changes.objective = objective;
  }
  if (tokenBudget !== undefined && tokenBudget !== before.tokenBudget) {
    changes.tokenBudget = tokenBudget;
  }
  if (Object.keys(changes).length === 0) {
    json(res, 200, { goal: before });
    return;
  }

  const updated = await taskOps.updateTaskGoalFields(goalId, changes, 'manual');
  if (!updated) {
    // 条件更新未命中（并发下落终态）⇒ 与"已是终态"同口径回 409，不谎报成功
    json(res, 409, {
      error: { message: `目标 ${goalId} 已不可改写（终态）` },
    });
    return;
  }
  await taskOps.emitGoalUpdated({
    sessionId: updated.sessionId,
    goalId: updated.id,
    changes,
    reason: 'manual',
  });
  json(res, 200, { goal: updated });
}

/**
 * dispatchGoalRoutes — 目标领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchGoalRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  _broadcastEvent: (event: string, data: unknown) => void,
  _handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  const [path] = url.split('?');

  try {
    if (path === '/v1/goals') {
      if (method === 'POST') {
        await handleCreateGoal(req, res);
        return true;
      }
      if (method === 'GET') {
        await handleListGoals(req, res);
        return true;
      }
      return false;
    }
    // `/v1/goals/{id}/cancel`（2026-12-16）：显式取消动作（幂等）
    const cancelMatch = /^\/v1\/goals\/([^/]+)\/cancel$/.exec(path);
    if (cancelMatch && method === 'POST') {
      await handleCancelGoal(res, decodeURIComponent(cancelMatch[1]));
      return true;
    }
    // `/v1/goals/{id}`：PATCH 改写目标陈述 / 预算 / 取消；DELETE 取消（终态收敛）
    const match = /^\/v1\/goals\/([^/]+)$/.exec(path);
    if (match) {
      const goalId = decodeURIComponent(match[1]);
      if (method === 'PATCH') {
        await handlePatchGoal(req, res, goalId);
        return true;
      }
      if (method === 'DELETE') {
        await handleCancelGoal(res, goalId);
        return true;
      }
    }
  } catch (err) {
    sendError(res, err);
    return true;
  }

  return false;
}
