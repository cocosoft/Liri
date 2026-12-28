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
// IMPLIED, BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import type http from 'http';
import {
  PDCA_LIST_DEFAULT_LIMIT,
  PDCA_LIST_MAX_LIMIT,
} from '@openliri/infra/constants';
import {
  sendApiError,
  sendError,
  readRequestBody,
  broadcastEvent,
} from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type {
  PdcaMetricsDto,
  PdcaOrchestratorPort,
} from '@openliri/service/runtime/api/taskOpsPorts';
import {
  PDCA_STEP_DECISIONS,
  isPdcaStepDecision,
} from './pdcaLifecycleHandlers';
export type { PdcaAbortSettledInput } from './pdcaLifecycleHandlers';
export {
  setPdcaAbortSettledHook,
  handlePdcaDecisionLog,
  scanAndAbortStalePdcaTasks,
  shouldEmitStartFailureReceipt,
  closeOutStartFailure,
} from './pdcaLifecycleHandlers';
export {
  handlePdcaStart,
  handlePdcaResumeTask,
  handlePdcaAbortTask,
  handlePdcaStatus,
  withProgressIteration,
} from './pdcaFlowHandlers';

const logger = getLogger('pdca:handlers');

/**
 * 中止已落终态的通知钩子（P2-E，2026-11-24）。
 *
 * ⚠️ **为什么用 hook 而不是直接 import**：`infrastructure`（service 层）不允许依赖
 * `tasks`（app 层）—— R00-001 实测阻断「infrastructure (service) → tasks (app)」。
 * 与 `setStageApprovalHandler` 同法：服务层只声明"落定后通知"，事件名与载荷由入口装配。
 */

/** 入口（`main.ts`）装配：广播 `pdca:stage:complete(cancelled)`，让前端徽标/抽屉进入终态 */
export async function handlePdcaAudit(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    let orchestrator: PdcaOrchestratorPort | null = null;
    try {
      orchestrator = await (
        await getCoreAPI().getTaskOpsPort()
      ).getPdcaOrchestrator(taskId);
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorImportFailed',
      });
    } /* 可选模块, 加载失败时降级 */
    if (!orchestrator) {
      // 2026-11-07（真机）：报告由 `persistAuditReportFile` 落盘
      // （`~/.pyapp/data/task-audits/{taskId}.json`，注释即写明「重启后可恢复」），
      // 但此前**无读取点** ⇒ 重启后只回 `{error:'Not available'}`（真实报告就在磁盘上）。
      // 现按落盘报告恢复；确实没有报告 ⇒ 404（不再假成功）。
      const port = await getCoreAPI().getTaskOpsPort();
      const persisted = await port.readTaskAuditReport?.(taskId);
      if (persisted) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(persisted));
        return;
      }
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: `PDCA 任务审计报告不存在：${taskId}`,
        details: { taskId },
      });
      return;
    }
    const report = orchestrator.generateReport();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(report));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 步骤审查 / 决策的公共准入（HTTP 未受信边界）。
 *
 * 2026-11-08（真机 `pdca_mw7g2qiv`）：这两个端点此前**不看任务状态** —— 对已 completed 的
 * 任务仍会真的重跑一次 Reviewer（模型调用 + 覆盖历史审查分），`decide` 还能把已完成步骤
 * 改成 `pending`（实测 `phase=completed` / `plan.status=completed` / `step.status=pending`
 * 自相矛盾），`retry` 同时递增 `retryCount`。不存在的 stepId 则回 500（"Step not found"），
 * 与其它端点的 404 口径不一致。
 *
 * 2026-11-08（真机 `pdca_mw7m52sy`）：规划期（`phase=plan`、尚无 plan）调用这两个端点，
 * 原先直达编排器 ⇒ `reviewStep/decideStep` 抛 `No plan created` ⇒ **500**。计划未就绪是
 * 可预期的状态冲突，回 409 `plan_not_ready`（与"步骤不存在"的 404 区分）。
 *
 * 已响应 ⇒ 返回 true（调用方直接 return）。
 */
function rejectTerminalOrMissingStep(
  res: http.ServerResponse,
  orchestrator: PdcaOrchestratorPort,
  taskId: string,
  stepId: string,
  terminalPhases: ReadonlySet<string>
): boolean {
  const status = orchestrator.getStatus() as {
    phase?: string;
    plan?: { steps?: Array<{ id: string }> };
  };
  const phase = status.phase;
  if (phase !== undefined && terminalPhases.has(phase)) {
    sendApiError(res, {
      status: 409,
      code: 'task_terminal',
      message: `任务已终止（phase=${phase}），不可再审查/决策步骤`,
      details: { taskId, stepId, phase },
    });
    return true;
  }
  const steps = status.plan?.steps;
  if (!steps || steps.length === 0) {
    sendApiError(res, {
      status: 409,
      code: 'plan_not_ready',
      message: `任务尚无计划（phase=${phase ?? 'unknown'}），暂不可审查/决策步骤`,
      details: { taskId, stepId, phase },
    });
    return true;
  }
  if (!steps.some((s) => s.id === stepId)) {
    sendApiError(res, {
      status: 404,
      code: 'step_not_found',
      message: `步骤不存在：${stepId}`,
      details: { taskId, stepId },
    });
    return true;
  }
  return false;
}

/**
 * 审阅 PDCA 步骤
 */
export async function handlePdcaReviewStep(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string,
  stepId: string
): Promise<void> {
  try {
    let orchestrator: PdcaOrchestratorPort | null = null;
    try {
      orchestrator = await (
        await getCoreAPI().getTaskOpsPort()
      ).getPdcaOrchestrator(taskId);
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorImportFailed',
      });
    } /* 可选模块, 加载失败时降级 */
    if (!orchestrator) {
      // 2026-11-07（真机）：原实现回 `200 {error:'Not available'}` —— 与 `confirm` 同源的
      // 假成功（调用方无法区分"已审阅"与"什么都没做"）。任务未装载/不存在 ⇒ 404。
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: `PDCA 任务不存在或未在运行：${taskId}`,
        details: { taskId },
      });
      return;
    }
    const { terminal } = await (
      await getCoreAPI().getTaskOpsPort()
    ).getPdcaStatusSets();
    if (
      rejectTerminalOrMissingStep(res, orchestrator, taskId, stepId, terminal)
    )
      return;
    const review = await orchestrator.reviewStep(stepId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(review));
    broadcastEvent('pdca:reviewed', { taskId, stepId, review });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 决定 PDCA 步骤
 */
export async function handlePdcaDecideStep(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string,
  stepId: string
): Promise<void> {
  try {
    let decision = '';
    try {
      const body = await readRequestBody(req);
      const parsed = JSON.parse(body || '{}') as { decision?: unknown };
      decision = typeof parsed.decision === 'string' ? parsed.decision : '';
    } catch {
      // 请求体不是合法 JSON ⇒ 按"缺/非法 decision"处理（400，而非 500）
      decision = '';
    }
    if (!isPdcaStepDecision(decision)) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_decision',
        message: `decision 取值非法（允许：${PDCA_STEP_DECISIONS.join(' / ')}）`,
        details: { decision, allowed: PDCA_STEP_DECISIONS },
      });
      return;
    }
    let orchestrator: PdcaOrchestratorPort | null = null;
    try {
      orchestrator = await (
        await getCoreAPI().getTaskOpsPort()
      ).getPdcaOrchestrator(taskId);
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorImportFailed',
      });
    } /* 可选模块, 加载失败时降级 */
    if (!orchestrator) {
      // 2026-11-07（真机）：与 review / confirm 同口径 —— 不再回 `200 {error}` 假成功。
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: `PDCA 任务不存在或未在运行：${taskId}`,
        details: { taskId },
      });
      return;
    }
    const { terminal } = await (
      await getCoreAPI().getTaskOpsPort()
    ).getPdcaStatusSets();
    if (
      rejectTerminalOrMissingStep(res, orchestrator, taskId, stepId, terminal)
    )
      return;
    await orchestrator.decideStep(stepId, decision);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    broadcastEvent('pdca:decided', { taskId, stepId, decision });
  } catch (err) {
    sendError(res, err);
  }
}

/** 列表摘要条目 —— **不含** `plan` / `audit` / `lifecycle` 等大载荷（详情走 `GET /v1/pdca/:id`） */
interface PdcaListItem {
  taskId: string;
  phase: string;
  status: string;
  planId?: string;
  description?: string;
  source?: 'checkpoint';
  workItemId?: string;
  projectId?: string;
  workspaceId?: string;
  sessionId?: string;
  progress?: Record<string, number>;
  updatedAt?: string;
}

/** 进度只保留数值字段（防止把 `progress` 之外的大对象带进摘要） */
function pickProgress(
  item: Record<string, unknown>
): Record<string, number> | undefined {
  const progress = item.progress as Record<string, unknown> | undefined;
  if (!progress || typeof progress !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const key of [
    'total',
    'pending',
    'running',
    'completed',
    'failed',
    'cancelled',
    'percent',
  ]) {
    const value = progress[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 活动时间：内存条目取生命周期最后事件（实时），检查点条目取 `updatedAt`（落盘时间）。
 * 缺省返回 `undefined` ⇒ 排序时排最后（不伪造时间）。
 */
function resolveUpdatedAt(item: Record<string, unknown>): string | undefined {
  if (typeof item.updatedAt === 'string' && item.updatedAt)
    return item.updatedAt;
  const lifecycle = item.lifecycle;
  if (!Array.isArray(lifecycle)) return undefined;
  const last = lifecycle[lifecycle.length - 1] as
    | Record<string, unknown>
    | undefined;
  const ts = last?.['timestamp'];
  return typeof ts === 'number' && Number.isFinite(ts)
    ? new Date(ts).toISOString()
    : undefined;
}

/** 把完整状态/检查点投影成列表摘要（字段白名单，杜绝大载荷外泄） */
function summarizePdcaItem(
  item: Record<string, unknown>,
  opts: { source?: 'checkpoint' } = {}
): PdcaListItem {
  const summary: PdcaListItem = {
    taskId: String(item.taskId ?? ''),
    phase: typeof item.phase === 'string' && item.phase ? item.phase : 'none',
    status:
      typeof item.status === 'string' && item.status ? item.status : 'unknown',
  };
  for (const key of [
    'planId',
    'description',
    'workItemId',
    'projectId',
    'workspaceId',
    'sessionId',
  ] as const) {
    const value = item[key];
    if (typeof value === 'string' && value.length > 0) summary[key] = value;
  }
  const progress = pickProgress(item);
  if (progress) summary.progress = progress;
  if (opts.source) summary.source = opts.source;
  const updatedAt = resolveUpdatedAt(item);
  if (updatedAt) summary.updatedAt = updatedAt;
  return summary;
}

/** 条数归一：非法/非正 ⇒ 默认值；超过上限 ⇒ 截到上限 */
function normalizeListLimit(value: unknown): number {
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return PDCA_LIST_DEFAULT_LIMIT;
  return Math.min(Math.floor(limit), PDCA_LIST_MAX_LIMIT);
}

/** 偏移归一：非法/负数 ⇒ 0 */
function normalizeListOffset(value: unknown): number {
  const offset = Number(value);
  return Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
}

/** 时间戳比较键（缺省/不可解析 ⇒ 0，排最后） */
function toTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 列出所有 PDCA 任务（**摘要**，2026-11-08 改造）
 *
 * POST /v1/pdca/list
 * 请求体（可选）: { workspaceId?, projectId?, sessionId?, limit?, offset? }
 * 数据源 = 内存 orchestrator（活跃）+ checkpoint 回退（跨重启遗留，1-5 P1 前置 2026-09-03）：
 * checkpoint 含 Gap D 修复保留的归属字段（workItemId/workspaceId/projectId/status/phase），
 * 重启后 list 不再为空。过滤字段取自各条目的归属（checkpoint 优先）。
 *
 * 返回 `{ items, total, limit, offset }`：`items` 按最近活动时间倒序、默认 200 条（上限 500）；
 * 每项只含列表渲染所需字段（不含 `plan` / `audit` / `lifecycle`）。
 */
export async function handlePdcaList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    let filter: {
      workspaceId?: string;
      projectId?: string;
      sessionId?: string;
      limit?: number;
      offset?: number;
    };
    try {
      const body = await readRequestBody(req);
      const parsed = JSON.parse(body || '{}') as typeof filter;
      filter = parsed;
    } catch {
      filter = {};
    }

    // checkpoint 目录索引（taskId → checkpoint，归属/状态权威）
    // 2026-09-29（台账「另案 ⑥」）：改用桥接层的**带记忆索引** —— 原实现对整个目录逐文件
    // `readFileSync`+`JSON.parse`（真实目录 3394 个 json ⇒ ≈**1.0s/请求**），
    // 且与 `listPdcaCheckpoints()` 重复实现（GR02 实现唯一性）。
    const ckByTask = await (
      await getCoreAPI().getTaskOpsPort()
    ).getPdcaCheckpointIndex();

    // 内存 orchestrator 条目（活跃任务）——checkpoint 归属字段回填（checkpoint 优先）
    let memoryItems: Record<string, unknown>[] = [];
    try {
      const orchestrators = await (
        await getCoreAPI().getTaskOpsPort()
      ).listPdcaOrchestrators();
      memoryItems = orchestrators.map((o) => {
        const st = o.getStatus();
        return (st ?? {}) as Record<string, unknown>;
      });
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorImportFailed',
      });
    } /* 可选模块, 加载失败时降级 */

    const inMemoryIds = new Set(
      memoryItems.map((it) => it.taskId as string).filter(Boolean)
    );
    const items: Record<string, unknown>[] = memoryItems.map((st) => {
      const ck = ckByTask.get(st.taskId as string);
      if (!ck) return st;
      // 内存态优先（phase/status/lifecycle 实时），归属字段 checkpoint 兜底
      return {
        ...st,
        workItemId: ck.workItemId ?? st.workItemId,
        projectId: ck.projectId ?? st.projectId,
        workspaceId: ck.workspaceId ?? st.workspaceId,
        sessionId: ck.sessionId ?? st.sessionId,
        status: st.status ?? ck.status,
        phase: st.phase ?? ck.phase,
      };
    });

    // checkpoint-only 任务（跨重启遗留/未加载到内存）——补全统一字段
    for (const [taskId, ck] of ckByTask) {
      if (inMemoryIds.has(taskId)) continue;
      items.push({
        taskId,
        phase: ck.phase ?? 'none',
        status: ck.status ?? 'unknown',
        description: ck.description ?? undefined,
        workItemId: ck.workItemId ?? undefined,
        projectId: ck.projectId ?? undefined,
        workspaceId: ck.workspaceId ?? undefined,
        sessionId: ck.sessionId ?? undefined,
        updatedAt: typeof ck.updatedAt === 'string' ? ck.updatedAt : undefined,
        source: 'checkpoint',
      });
    }

    // 过滤（归属字段精确匹配，缺省字段不过滤）
    const filtered = items.filter((item) => {
      if (filter.workspaceId && item.workspaceId !== filter.workspaceId) {
        return false;
      }
      if (filter.projectId && item.projectId !== filter.projectId) {
        return false;
      }
      if (filter.sessionId && item.sessionId !== filter.sessionId) {
        return false;
      }
      return true;
    });

    // 摘要化 + 倒序（最近活动在前）+ 分页截断（2026-11-08：原为全量完整状态，1.19 MB）
    const summaries = filtered
      .map((item) =>
        item.source === 'checkpoint'
          ? summarizePdcaItem(item, { source: 'checkpoint' })
          : summarizePdcaItem(item)
      )
      .sort((a, b) => toTimeMs(b.updatedAt) - toTimeMs(a.updatedAt));
    const total = summaries.length;
    const limit = normalizeListLimit(filter.limit);
    const offset = normalizeListOffset(filter.offset);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        items: summaries.slice(offset, offset + limit),
        total,
        limit,
        offset,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 获取 PDCA 监控指标（S1 灰度观测，P1-5 §5 S1）
 *
 * GET /v1/tasks/pdca/metrics
 * 数据来源：LongRunningTaskOrchestrator.getAllOrchestrators() → getMetrics()。
 * 步骤级统计经 TaskOrchestrator 单例（taskOrchestrator），经典路径（LongRunningTaskOrchestrator）
 * 与快速路径（PlanDrivenLoop 的 markStepRunning/Completed/Failed）记账同源（S1 验证结论）；
 * totalCycles 仅统计经典路径生命周期事件，快速路径按 decomposed=true 的 run 计数由 S2 落库补齐。
 * 返回：{ tasks: [{ taskId, metrics }], total: 聚合指标 }
 */
export async function handlePdcaMetrics(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    let tasks: Array<{ taskId: string; metrics: PdcaMetricsDto }> = [];
    try {
      const orchestrators = await (
        await getCoreAPI().getTaskOpsPort()
      ).listPdcaOrchestrators();
      tasks = orchestrators.map((o) => {
        const status = o.getStatus() as { taskId?: string };
        return {
          taskId: status?.taskId ?? 'unknown',
          metrics: o.getMetrics(),
        };
      });
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorImportFailed',
      });
    } /* 可选模块, 加载失败时降级 */

    const count = tasks.length;
    const total: PdcaMetricsDto = {
      totalCycles: tasks.reduce((s, t) => s + t.metrics.totalCycles, 0),
      totalSteps: tasks.reduce((s, t) => s + t.metrics.totalSteps, 0),
      completedSteps: tasks.reduce((s, t) => s + t.metrics.completedSteps, 0),
      failedSteps: tasks.reduce((s, t) => s + t.metrics.failedSteps, 0),
      avgStepDurationMs:
        count > 0
          ? Math.round(
              tasks.reduce((s, t) => s + t.metrics.avgStepDurationMs, 0) / count
            )
          : 0,
      avgReviewScore:
        count > 0
          ? Math.round(
              tasks.reduce((s, t) => s + t.metrics.avgReviewScore, 0) / count
            )
          : 0,
      reviewPassRate:
        count > 0
          ? Math.round(
              tasks.reduce((s, t) => s + t.metrics.reviewPassRate, 0) / count
            )
          : 100,
      toolFailureSteps: tasks.reduce(
        (s, t) => s + t.metrics.toolFailureSteps,
        0
      ),
      abortRate:
        count > 0
          ? Math.round(
              tasks.reduce((s, t) => s + t.metrics.abortRate, 0) / count
            )
          : 0,
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tasks, total }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 确认 PDCA 任务
 *
 * 2026-10-31（可证缺陷修复）：**不再假成功**。
 * app 侧编排器**没有** `confirm` 方法（见 `taskOpsPorts.ts` 的端口注释），旧实现
 * `await orchestrator.confirm?.(undefined)` 恒为 no-op，却回 `{ok:true}`；编排器缺失时
 * 又回 `200 + {error:'Not available'}` —— 调用方无法区分"已确认"与"什么都没做"。
 * 现按真实能力回应：任务不存在 ⇒ 404；能力未实现 ⇒ 501；真正执行 ⇒ 200。
 */
export async function handlePdcaConfirm(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    let orchestrator: PdcaOrchestratorPort | null = null;
    try {
      orchestrator = await (
        await getCoreAPI().getTaskOpsPort()
      ).getPdcaOrchestrator(taskId);
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorImportFailed',
      });
    } /* 可选模块, 加载失败时降级 */
    if (!orchestrator) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: `PDCA 任务不存在或未在运行：${taskId}`,
        details: { taskId },
      });
      return;
    }
    if (typeof orchestrator.confirm !== 'function') {
      logger.warn('pdca:confirm_unavailable', { taskId });
      sendApiError(res, {
        status: 501,
        code: 'not_implemented',
        message: '当前编排器未提供 confirm 能力（尚未实现），未执行任何操作',
        details: { taskId },
      });
      return;
    }
    await orchestrator.confirm();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (err) {
    sendError(res, err);
  }
}
