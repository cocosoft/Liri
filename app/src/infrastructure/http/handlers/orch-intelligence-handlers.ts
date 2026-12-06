/**
 * 编排智能 API 处理器
 *
 * 提供变更影响评估、风险识别、决策分级、异常升级、资源调度的 REST API：
 * - POST /v1/workspaces/:id/intelligence/impact   变更影响评估
 * - POST /v1/workspaces/:id/intelligence/risks    风险识别
 * - POST /v1/workspaces/:id/intelligence/decision  决策分级
 * - POST /v1/workspaces/:id/intelligence/escalate  异常升级
 * - GET  /v1/workspaces/:id/intelligence/escalations 活跃异常列表
 * - POST /v1/workspaces/:id/intelligence/schedule  资源调度
 * - POST /v1/workspaces/:id/intelligence/release   资源释放（B4，2026-12-06）
 * - GET  /v1/workspaces/:id/intelligence/resources 资源状态
 */

import type http from 'http';
import { handleError } from '@openliri/infra/error';
import type { HandlerCtx } from './handler-utils';
// C1（2026-09-30 D-113，`workspace` 域 P1）：5 个单例改经服务层端口**聚合句柄**
// （原具名导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
// B8（2026-12-06）：显式 opt-in 时按 workspaceId 解析工作区，读取 workItem 存量 priority
import { resolveWorkspacePath } from './workspaces-handlers';

/**
 * POST /v1/workspaces/:id/intelligence/impact
 * 变更影响评估
 */
export async function handleImpactAnalysis(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { changedFiles, changedContent } = data;

    if (!changedFiles || !Array.isArray(changedFiles)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺少必要参数：changedFiles' }));
      return;
    }

    const { changeImpactAnalyzer } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const result = changeImpactAnalyzer.analyze(
      changedFiles,
      changedContent || ''
    );

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:orch',
      action: 'impact_analysis',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '变更影响评估失败' }));
    }
  }
}

/**
 * POST /v1/workspaces/:id/intelligence/risks
 * 风险识别
 */
export async function handleRiskDetection(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { title, description, changedFiles } = data;

    if (!title) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺少必要参数：title' }));
      return;
    }

    const { riskDetector } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const risks = riskDetector.detect(
      title,
      description || '',
      changedFiles || []
    );

    const summary = riskDetector.getRiskSummary(risks);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ risks, summary }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:orch',
      action: 'risk_detection',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '风险识别失败' }));
    }
  }
}

/**
 * POST /v1/workspaces/:id/intelligence/decision
 * 决策分级
 */
export async function handleDecisionClassify(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { title, description, impactResult, risks } = data;

    if (!title) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺少必要参数：title' }));
      return;
    }

    const { decisionClassifier } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const result = decisionClassifier.classify(
      title,
      description || '',
      impactResult || null,
      risks || []
    );

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:orch',
      action: 'decision_classify',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '决策分级失败' }));
    }
  }
}

/**
 * POST /v1/workspaces/:id/intelligence/escalate
 * 异常升级记录
 */
export async function handleEscalation(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { workItemId, type, description, suggestedDirection } = data;

    if (!workItemId || !type || !description) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: '缺少必要参数：workItemId, type, description' })
      );
      return;
    }

    const { escalationManager } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const request = escalationManager.recordEscalation(
      workItemId,
      type,
      description,
      suggestedDirection || ''
    );

    const shouldEscalate = escalationManager.shouldEscalate(workItemId, type);
    const advice = escalationManager.getEscalationAdvice(workItemId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        escalation: request,
        shouldEscalate,
        advice,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:orch',
      action: 'escalation',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '异常升级失败' }));
    }
  }
}

/**
 * GET /v1/workspaces/:id/intelligence/escalations
 * 获取活跃异常列表
 */
export async function handleGetEscalations(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { escalationManager } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const active = escalationManager.getActiveEscalations();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(active));
  } catch (err) {
    void handleError(err, {
      module: 'infra:handler:orch',
      action: 'get_escalations',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '获取活跃异常失败' }));
    }
  }
}

/**
 * POST /v1/workspaces/:id/intelligence/schedule
 * 资源调度
 *
 * B8（2026-12-06）：新增**显式 opt-in** `useWorkItemPriority: true` —— 调用方未显式传
 * `priority` 时，按路由里的 workspaceId 读取该 workItem 的存量 `priority` 作为调度优先级；
 * 不传该字段时行为与既有完全一致（`priority || 0`）。响应每条结果附 `prioritySource`
 * （`request` / `work_item` / `default`），让“实际用了哪个优先级”可观察。
 */
export async function handleResourceSchedule(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { workItemId, resources, priority, useWorkItemPriority } = data;

    if (!workItemId || !resources || !Array.isArray(resources)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺少必要参数：workItemId, resources' }));
      return;
    }

    const { resourceScheduler } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();

    // B8：优先级来源判定（显式 request > workItem 存量 > 默认 0）
    const requestPriority =
      typeof priority === 'number' && Number.isFinite(priority)
        ? priority
        : undefined;
    let workItemPriority: number | undefined;

    if (requestPriority === undefined && useWorkItemPriority === true) {
      const rawWorkspaceId = req.url?.match(
        /^\/v1\/workspaces\/([^/?]+)\/intelligence\/schedule/
      )?.[1];
      const wsPath = rawWorkspaceId
        ? await resolveWorkspacePath(decodeURIComponent(rawWorkspaceId))
        : null;
      if (wsPath) {
        try {
          const store = (
            await (
              await getCoreAPI().getWorkspaceOpsPort()
            ).getWorkspaceContext(wsPath)
          ).getWorkItemStore();
          const item = store.get(workItemId);
          if (
            typeof item?.priority === 'number' &&
            Number.isFinite(item.priority)
          ) {
            workItemPriority = item.priority;
          }
        } catch (err) {
          // 查不到不阻断调度：如实回落到 default，并统一留痕（CS03-002 不静默）
          await handleError(err, {
            module: 'infra:handler:orch',
            action: 'resource_priority_lookup',
          });
        }
      }
    }

    const decided = decideSchedulePriority({
      ...(requestPriority !== undefined ? { priority: requestPriority } : {}),
      ...(workItemPriority !== undefined ? { workItemPriority } : {}),
      useWorkItemPriority,
    });
    const rawResults = resourceScheduler.requestResource(
      workItemId,
      resources,
      decided.priority
    );
    const results = Array.isArray(rawResults)
      ? rawResults.map((item) => ({
          ...(item as Record<string, unknown>),
          prioritySource: decided.source,
        }))
      : rawResults;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(results));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:orch',
      action: 'resource_schedule',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '资源调度失败' }));
    }
  }
}

/**
 * POST /v1/workspaces/:id/intelligence/release
 * 资源释放（B4，2026-12-06）
 *
 * 背景：`ResourceScheduler.releaseResource` 此前**零调用者** ⇒ 工作项结束后资源锁
 * 只进不出，等待队列永远拿不到下一个。本入口与 `schedule` 对称，由调用方在工作项
 * 结束时释放；仅释放**本工作项持有**的资源（`releaseResource` 内部校验持有者）。
 */
export async function handleResourceRelease(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { workItemId, resources } = data;

    if (!workItemId || !Array.isArray(resources)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺少必要参数：workItemId, resources' }));
      return;
    }

    const { resourceScheduler } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const released: string[] = [];
    for (const resource of resources) {
      if (typeof resource !== 'string' || resource.trim() === '') continue;
      resourceScheduler.releaseResource(resource, workItemId);
      released.push(resource);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ released }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:orch',
      action: 'resource_release',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '资源释放失败' }));
    }
  }
}

/**
 * GET /v1/workspaces/:id/intelligence/resources
 * 获取资源状态
 */
export async function handleGetResources(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { resourceScheduler } = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getOrchIntelligence();
    const status = resourceScheduler.getResourceStatus();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status));
  } catch (err) {
    void handleError(err, {
      module: 'infra:handler:orch',
      action: 'get_resources',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '获取资源状态失败' }));
    }
  }
}

/**
 * B8（2026-12-06）：资源调度的**优先级来源判定**（纯函数，导出供单测）。
 *
 * 口径：显式 `priority`（已校验为有限数）> workItem 存量 `priority`（仅 `useWorkItemPriority === true`）
 * > 默认 `0`。不传 opt-in 时与既有 `priority || 0` 行为完全一致。
 */
export function decideSchedulePriority(params: {
  /** 请求显式传入的 priority（调用方已做有限数校验；缺省 = 未传/非法） */
  priority?: number;
  useWorkItemPriority?: unknown;
  /** workItem 存量 priority（查不到/非法 ⇒ 缺省） */
  workItemPriority?: number;
}): {
  priority: number;
  source: 'request' | 'work_item' | 'default';
} {
  if (params.priority !== undefined) {
    return { priority: params.priority, source: 'request' };
  }
  if (
    params.useWorkItemPriority === true &&
    params.workItemPriority !== undefined
  ) {
    return { priority: params.workItemPriority, source: 'work_item' };
  }
  return { priority: 0, source: 'default' };
}
