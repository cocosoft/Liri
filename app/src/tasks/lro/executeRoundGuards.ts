// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * executeRoundGuards —— PDCA 执行循环的**轮级守卫**（P3-2 拆分，从
 * `LongRunningTaskOrchestrator._runExecuteDecideLoop` 原样外移）。
 *
 * 三个纯编排动作：轮前准入拒绝、轮尾 review/decide 与停止闸门、轮次上限强制退出。
 * 宿主只按返回的失败码（或哨兵）分派控制流；计划落库、告警与日志语义未变。
 */
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { MS_PER_MINUTE, MS_PER_SECOND } from '@openliri/infra/constants';
import type { Plan, PlanStep } from '../TaskOrchestrator';
import {
  PLAN_STATUS_FAILED,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_PENDING,
  taskOrchestrator,
} from '../TaskOrchestrator';
import { validatePlanAdmission } from '../planAdmission';
// P2-1（2026-11-24，R09-013）：计划状态转移审计（唯一入口）
import { auditPlanStatusChange } from '../plan/planStatusAudit';
import { shouldStopForPendingApproval } from './stepSuspension';
import { budgetStopped } from './failureRecovery';

export interface RoundGuardDeps {
  taskId: string;
  planId: string | null;
  savePlan: (plan: Plan) => void;
}

const logger = getLogger('tasks:longRunning');

/** P0-A 残留（2026-12-07）：批次边界让位用户回合的轮询间隔 */
export const USER_TURN_YIELD_POLL_MS = MS_PER_SECOND / 2;
/** 让位上限：超过则放弃等待并继续（避免会话标记卡死时任务永久阻塞） */
export const USER_TURN_YIELD_MAX_WAIT_MS = MS_PER_MINUTE * 10;

/**
 * 会话侧「用户回合是否在飞」端口（由 chat 装配期注册一次）。
 *
 * 为什么用端口：tasks 层不得反向依赖 chat 层；`ExecuteRoundGuards` 又需要在**批次边界**
 * 感知同会话的用户回合（流式/非流式都经会话互斥）。未注册 ⇒ 视为无用户回合（no-op）。
 */
export interface SessionTurnPort {
  isTurnActive: (sessionId: string) => boolean;
}

let sessionTurnPort: SessionTurnPort | undefined;

/** 注册/注销端口（装配期调用一次；`undefined` = 注销，供测试隔离） */
export function setSessionTurnPort(next: SessionTurnPort | undefined): void {
  sessionTurnPort = next;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 批次边界让位用户回合（P0-A 残留，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 缺陷实证：计划在回合结束后自主执行；用户发新消息时计划仍在跑，双方抢同一会话上下文。
 * 现口径：每个批次开始前检查同会话是否有用户回合在飞 —— 有则**等待**（不中止、不改计划
 * 状态），回合结束后自动继续。既避免抢上下文，又保留后续可续跑（无需重建计划）。
 *
 * @returns `true` ⇒ 调用方必须停止（任务已中止）；`false` ⇒ 可继续执行
 */
export async function yieldBatchToUserTurn(
  isAborted: () => boolean,
  sessionId: string | null,
  opts?: { pollMs?: number; maxWaitMs?: number }
): Promise<boolean> {
  if (isAborted()) return true;
  if (!sessionId || !sessionTurnPort) return false;
  if (!sessionTurnPort.isTurnActive(sessionId)) return false;

  const pollMs = opts?.pollMs ?? USER_TURN_YIELD_POLL_MS;
  const maxWaitMs = opts?.maxWaitMs ?? USER_TURN_YIELD_MAX_WAIT_MS;
  const startedAt = Date.now();
  logger.info('[orchestrator] 同会话有用户回合在飞，计划在批次边界暂停推进', {
    sessionId,
  });
  while (sessionTurnPort.isTurnActive(sessionId)) {
    if (isAborted()) return true;
    if (Date.now() - startedAt >= maxWaitMs) {
      logger.warn('[orchestrator] 让位用户回合超时，恢复计划推进', {
        sessionId,
        waitedMs: Date.now() - startedAt,
      });
      return false;
    }
    await sleep(pollMs);
  }
  logger.info('[orchestrator] 用户回合结束，计划继续推进', {
    sessionId,
    waitedMs: Date.now() - startedAt,
  });
  return false;
}

/** 轮尾停止哨兵：外部闸门（如等待人工审批）命中 ⇒ 宿主仅退出循环，不记失败原因。 */
export const ROUND_STOP_EXTERNAL = 'round_stop:external';

/**
 * 在**结算暂缓窗口**内执行一轮 `execute → review/decide`（2026-12-06）。
 *
 * 轮尾 review 可能把已完成步骤重新置 pending（retry）；若步骤完成时立即结算计划，
 * 会先发 `completed`、下一轮再改回 `running`（真机 `session_mxbt7dyl9a56812e89`）。
 * 这里用 `finally` 保证窗口一定退出，避免异常路径把计划永久留在暂缓态。
 */
export async function runWithSettlementDeferred<T>(
  planId: string,
  execute: () => Promise<unknown>,
  review: () => Promise<T>
): Promise<T> {
  taskOrchestrator.beginPlanSettlementDeferral(planId);
  try {
    await execute();
    return await review();
  } finally {
    taskOrchestrator.endPlanSettlementDeferral(planId);
  }
}

/** 落失败终态（与循环内原写法一致：status/completedAt + 持久化）。 */
function markPlanFailed(
  plan: Plan,
  deps: RoundGuardDeps,
  reason: string
): void {
  auditPlanStatusChange(plan, PLAN_STATUS_FAILED, reason);
  plan.status = PLAN_STATUS_FAILED;
  plan.completedAt = new Date().toISOString();
  deps.savePlan(plan);
}

/**
 * 轮前准入校验：不通过则计划落 failed 并返回失败码 `PLAN_ADMISSION_REJECTED`。
 */
export function rejectUnadmittedPlan(
  plan: Plan,
  maxSteps: number,
  deps: RoundGuardDeps
): string | null {
  const admission = validatePlanAdmission(plan, { maxSteps });
  if (admission.ok) return null;

  markPlanFailed(plan, deps, 'admission_rejected');
  void handleError(
    new AppError(
      `计划未通过准入校验：${admission.reason}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'PLAN_ADMISSION_REJECTED',
      {
        taskId: deps.taskId,
        planId: deps.planId,
        reason: admission.reason,
        steps: plan.steps.map((s) => s.id),
      }
    ),
    { module: 'tasks:longRunning', action: 'planAdmission' }
  );
  return 'PLAN_ADMISSION_REJECTED';
}

/**
 * 轮尾 review/decide + 停止闸门。
 *
 * 仅 `completed && !decision` 的步骤参与（幂等）；返回 `ROUND_STOP_EXTERNAL`
 * 表示外部闸门命中，返回 `DAILY_BUDGET_EXHAUSTED` 表示日预算耗尽。
 */
export async function reviewAndDecideRound(
  plan: Plan,
  deps: RoundGuardDeps & {
    autoDecideStep: (stepId: string) => Promise<unknown>;
  }
): Promise<string | null> {
  for (const step of plan.steps) {
    if (step.status === STEP_STATUS_COMPLETED && !step.decision) {
      await deps.autoDecideStep(step.id);
    }
  }

  if (shouldStopForPendingApproval('iteration', deps.taskId, deps.planId, plan))
    return ROUND_STOP_EXTERNAL;
  if (budgetStopped(plan)) return 'DAILY_BUDGET_EXHAUSTED';
  return null;
}

/**
 * 轮次上限强制退出：无可重试步骤且已达上限 ⇒ 计划落 failed 并返回
 * `PDCA_MAX_ITERATIONS`；否则返回 `null`（继续下一轮）。
 */
export function enforceMaxIterations(
  plan: Plan,
  iterations: number,
  maxIterations: number,
  stepStatuses: Array<
    Pick<PlanStep, 'id' | 'status' | 'decision' | 'retryCount'>
  >,
  deps: RoundGuardDeps
): string | null {
  const hasRetry = plan.steps.some(
    (s) => s.status === STEP_STATUS_PENDING && s.decision === undefined
  );
  if (hasRetry || iterations < maxIterations) return null;

  markPlanFailed(plan, deps, 'max_iterations');
  void handleError(
    new AppError(
      'PDCA exceeded max iterations, forced abort',
      ErrorCategory.OPERATION,
      ErrorSeverity.HIGH,
      'PDCA_MAX_ITERATIONS',
      {
        taskId: deps.taskId,
        planId: deps.planId,
        iterations,
        maxIterations,
        steps: stepStatuses,
      }
    ),
    { module: 'tasks:longRunning', action: 'runFullPdca' }
  );
  return 'PDCA_MAX_ITERATIONS';
}
