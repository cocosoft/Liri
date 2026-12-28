/**
 * LongRunningTaskOrchestrator — PDCA 长程任务编排器
 *
 * 四阶段闭环：
 *   PLAN → 创建 Planner SubAgent，分析任务，输出 Plan + 验收标准
 *   EXECUTE → 逐 Step 创建 Executor SubAgent，执行并记录
 *   REVIEW → 创建 Reviewer SubAgent，对比验收标准与输出
 *   DECIDE → 根据审查结果 approve / retry / skip / escalate
 *
 * 复用组件：
 *   TaskOrchestrator（Plan 存储）、LifecycleTracker（生命周期）、
 *   AgentIsolation（隔离）、TOOL_CATEGORIES（角色工具范围，经 getRealToolNamesForTask 派生）
 */

import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { Span, SpanStatusCode } from '@opentelemetry/api';
import { configManager } from '@openliri/infra/config';
import { resolveDbPath } from '@openliri/infra/environment';
import { resolveRoleModel } from './lro/pdcaRoleModel.js';
import { taskOrchestrator } from './TaskOrchestrator';
import { emitPdcaLiveEvent } from './PdcaLiveEvents';
import type { Plan, PlanStep } from './TaskOrchestrator';
// P2-1（2026-11-24，R09-013）：计划状态转移审计（唯一入口）
import { auditPlanStatusChange } from './plan/planStatusAudit';
import { parsePlanDraft } from './planOutputParser';
import type { PlanDraft } from './planOutputParser';
import {
  computeProgressFingerprint,
  shouldStopForStall,
} from './planAdmission';
import { TaskStatus } from './types';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { LifecycleTracker } from './LifecycleTracker';
import type { LifecycleEvent, LifecyclePhase } from './LifecycleTracker';
// 2026-12-03（Agent 治理）：生命周期 + 循环台账单一入口（实现见 lro/pdcaLifecycle）
import {
  recordPdcaLifecycle,
  type LoopStopReason,
} from './lro/pdcaLifecycle.js';
import { goalMetricsService } from './db/GoalMetricsService';
import {
  createAgentIsolation,
  throwIfAborted,
  registerIsolationToScope,
  alignTaskWorkspace,
} from '@modules/agent';
import { EffectScope } from '@modules/context';
import type { AuditReport } from './AuditReport';
import { formatReviewSummary } from './PlanReview';
import type { PlanReview, ReviewDecision } from './PlanReview';
import { createReviewGate } from './review/ReviewGate.js';
import type { ReviewGate, ReviewGateContext } from './review/ReviewGate.js';
import { GoalEvaluateGate } from './review/GoalEvaluateGate.js';
// T-②02（2026-10-03）：目标偏差判定（纯函数，判定与接线分离）+ 事件落盘
import { evaluateGoalDeviation } from './review/GoalDeviation.js';
import { emitGoalDeviation } from './goal/GoalEvents';
// T-②06（2026-10-03）：经验自动演化（PDCA 终态收口点触发；聚合式，跨任务）
import {
  runAdaptationEvolution,
  createEvolutionDeps,
} from './evolution/AdaptationEvolutionService';
import { TAORLoop } from '@modules/query';
import type { TAORLoopDeps } from '@modules/query';
import { VerifierAgent, createVerifierAgent } from '@modules/query';
import type { VerificationResult } from '@modules/query';
// 13-P0-2（2026-10-05）：验收标准结构化（存档回填时由文本重派生）
import { parseSuccessCriteria } from '@shared/utils/successCriteria';
import { FileLockManager, fileLockManager } from './FileLockManager.js';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import {
  syncPdcaWorkItemStatus,
  readPdcaCheckpoint,
} from './PdcaWorkItemBridge';
import type { PdcaPhase } from '@modules/tasks/phases';
import { findUnprovableCriteria } from '@shared/utils/successCriteria';
import { getToolRegistry, buildToolDefinitions } from '../tools/index.js';
import type { ToolUseContext } from '../tools/types/Tool.js';

// 大文件拆分（spec file-size-debt-partition-plan §44）：类型契约与任务消息助手外迁 `./lro/*`；
// 下述 re-export 保持**公开面不变**（原 `export` 的 4 个类型仍可从本文件取）。
// U-22/S1（2026-10-17）：计划生成/修复与步骤拓扑外移（行为等价搬迁）
import {
  groupStepsByDependency,
  repairAcceptanceCriteria,
  repairPlanJson,
  type PlannerRepairDeps,
} from './lro/plannerSupport.js';
// U-22/S1（2026-10-17）：PLAN 阶段外移（行为等价搬迁）
import { runPlanPhase } from './lro/planPhase.js';
// U-22/S1（2026-10-17）：步骤产物读写回与缺陷捕获外移（行为等价搬迁）
import {
  readBackWrittenArtifacts,
  recordEscalation,
  type StepArtifactsDeps,
} from './lro/stepArtifacts.js';
// U-22/S3（2026-10-17）：REVIEW/DECIDE 阶段外移（行为等价搬迁）
import {
  autoDecideStep,
  buildReviewGateContext,
  decideStep,
  reviewStep,
  type StepReviewDecideDeps,
} from './lro/stepReviewDecide.js';
// U-22/S1（2026-10-17）：跨重启恢复外移（行为等价搬迁）
// U-22/S2b（2026-10-17）：步骤执行主链外移（行为等价搬迁）
import {
  executeSingleStep,
  type StepExecutionDeps,
} from './lro/stepExecution.js';
import { resumeFromCheckpoint } from './lro/resumeFromCheckpoint.js';
// PR-5（2026-10-23）：步骤级审批挂起的落点与恢复（外移以守住 R04-001 行数上限）
import {
  resumeSuspendedSteps,
  shouldStopForPendingApproval as stopOnPending,
  suspendPlanForApproval,
} from './lro/stepSuspension.js';
// P3-2（2026-11-16）：执行循环的轮级守卫（准入 / 轮尾 review 与停止闸门 / 轮次上限）
import {
  enforceMaxIterations,
  rejectUnadmittedPlan,
  reviewAndDecideRound,
  ROUND_STOP_EXTERNAL,
  runWithSettlementDeferred,
} from './lro/executeRoundGuards.js';
// PR-5（2026-10-23）：目标级收敛判定与「未收敛」收尾（同上，外移守行数上限）
import { runGoalConvergenceGate } from './lro/goalConvergence.js';
// U-02（2026-10-19）：`/goal start` 目标 ↔ PDCA 终态绑定
import { settleGoalById } from '@openliri/tasks/goal/goalRunBinding';
import { finalizeEscalation } from './lro/escalationFinalize.js';
// U-22（2026-12-03）：步骤 TAORLoop 工厂注册点外移（守 R04-001 行数上限）
import { getStepLoopFactory } from './lro/stepLoopSupport.js';
import type { StepLoopFactory } from './lro/stepLoopSupport.js';
import {
  recordGoalStageMetric,
  runAdaptationEvolutionHook,
  evaluateGoalDeviationHook,
  persistMemoryFromAudit,
  persistReviewSample,
} from './lro/terminalHooks.js';
import type {
  PdcaStatus,
  PdcaMetrics,
  ExecutorFn,
  RoleConfig,
  TaskMessage,
  EscalationRecord,
} from './lro/contracts.js';
import { normalizeExecutorResult } from './lro/contracts.js';
// 2026-11-08：慢模型调用留痕（调用**进行中**告警，避免"不返回 ⇒ 无日志"）
import { watchSlowModelCall } from './lro/modelCallTrace.js';
// R16（台账 L-14）：任务/子代理**非 chat 管线**的模型用量计入每日预算
// （此路径不经 `ChatManager.recordChatResponseUsage`，故在默认执行器单点记账）。
import { recordDailyBudgetFromUsage } from '@modules/query/DailyBudgetManager';
// G-2/D（2026-10-11）：闸门**单一收口**（与流式/非流式 chat 同源判定），用于长程任务执行器
// 2026-11-08：整段外移 `./lro/executorBudgetGuard`（守住 R04-001 行数上限），语义逐字未变。
import { guardExecutorWithDailyBudget } from './lro/executorBudgetGuard.js';
export type {
  PdcaStatus,
  PdcaMetrics,
  TaskMessage,
  EscalationRecord,
} from './lro/contracts.js';
import {
  emitTaskEvent,
  createToolContext,
  emitTaskMessage,
} from './lro/taskMessaging.js';
// 大文件拆分（spec file-size-debt-partition-plan §46）：报告投影 + 纯函数判定外迁 `./lro/*`。
// LRO-13（2026-10-26）：阻塞命令台账 —— 续跑时同一 (命令, cwd, 策略版本) 直接短路
import {
  clearApprovedBlockedCommand,
  createTaskBlockedCommandLedger,
  type BlockedCommandEntry,
} from './lro/blockedCommandLedger.js';
import { resolveCommandPolicyVersion } from './lro/commandPolicyVersion.js';
import { runWithPlanFileRound } from './planRoundRecorder.js';
import type { TaskPolicySnapshot } from './lro/policySnapshot.js';
import {
  captureTaskPolicySnapshot,
  replayTaskPolicySnapshot,
} from './lro/policySnapshotWiring.js';
import {
  persistPdcaCheckpoint,
  // 别名仅为单行调用（R04-001 行数上限 1998/2000，展开会超）
  writeAbortCheckpoint as writeAbortCk,
} from './lro/checkpointPersist.js';
import {
  renderAuditReport,
  persistAuditReportFile,
  projectPdcaStatus,
  projectPdcaMetrics,
} from './lro/reporting.js';
import type { PdcaReportView } from './lro/reporting.js';
import {
  emitPdcaReceiptFromAudit,
  emitPdcaPendingAcceptanceReceipt,
} from './lro/terminalReceipt.js';
import { takeOneShotDegradation } from './lro/failureRecovery.js';
// B8（2026-11-09，设计稿 §5-3）：日预算耗尽 ⇒ 立即停止（与步骤侧共用终止原因真源）
import { budgetStopped } from './lro/failureRecovery.js';
import { stopPlanWithError } from './lro/planStop.js';
import { flushSupplements } from './lro/stepLoopSupport.js';
import {
  planTurnsExtensionDecision,
  shouldReRollExtendedStep,
  shouldAutoApprovePlan,
  decideTerminalOutcome,
} from './lro/pureDecisions.js';
// 纯函数判定原为公开导出 ⇒ re-export 保持公开面（spec §46）
export {
  planTurnsExtensionDecision,
  shouldReRollExtendedStep,
} from './lro/pureDecisions.js';

const logger = getLogger('tasks:longRunning');

export type { PdcaPhase };

// U-22/S2b（2026-10-17）：步骤执行纯函数助手外移 `./lro/stepHelpers`；
// 以下 re-export 保持**公开面不变**（既有导入路径/测试无需改动）。
export {
  isSecurityIntercepted,
  MAX_SECURITY_STEERS_PER_STEP,
  buildSecuritySteeringMessage,
  classifyArtifactAccess,
} from './lro/stepHelpers.js';
export type { ArtifactAccess } from './lro/stepHelpers.js';
export { collectPendingReadBacks } from './lro/stepArtifacts.js';

// （审计存储/记忆回写两个惰性端口解析器 + `AuditLogEntry`/`AuditStoreLike`/
//  `MemoryWritebackManager` + `replanMaxRetries` 已外迁 `./lro/portResolvers`，spec §45）

// （`PdcaStatus` / `PdcaMetrics` / `SubAgentHandle` / `RoleConfig` / `PLANNER_ROLE` /
//  `EXECUTOR_ROLE` / `ExecutorFn` / `TaskMessage` / `EscalationRecord` 已外迁
//  `./lro/contracts`，并由本文件 import + re-export 保持公开面，spec §44）
import { LongRunningTaskOrchestratorTaskBase } from './lroTaskBase';
import { activeOrchestrators } from './lroBase';

export class LongRunningTaskOrchestrator extends LongRunningTaskOrchestratorTaskBase {
  protected async _runExecuteDecideLoop(): Promise<PdcaStatus> {
    let allDone = false;
    let iterations = this._iterations;
    // P1/L8（2026-09-06）：上限随最新 plan 每轮重算——replan/escalate 会替换 plan.steps
    // （D5 增量 replan），入口只算一次会在步骤增多后被旧上限误杀（技术报告 E4/P3）。
    // 当前无 replan 时 steps 数每轮恒定 → 上限不变，行为兼容；仅替换后才发生"上限重算"。
    let maxIterations = 0;
    const resolveMaxIterations = (): number => {
      const cap = this._resolvePdcaMaxIterations(
        this.requirePlan().steps.length
      );
      if (cap !== maxIterations) {
        logger.info('[orchestrator] PDCA 轮次上限重算', {
          taskId: this.taskId,
          planId: this.planId,
          prev: maxIterations,
          next: cap,
        });
      }
      this._maxTurns = cap; // 同步 stage metric（_recordGoalStageMetric maxTurns）
      return cap;
    };
    maxIterations = resolveMaxIterations();

    // U-04（2026-10-17）：连续无进展硬停止。
    let lastFingerprint = '';
    let stallRounds = 0;
    const stallThreshold = this.resolveStallRounds();
    // 终态裁决（2026-10-17）：记录"为何以失败退出"，避免失败出口被无条件写成 completed。
    let failureReason: string | null = null;

    while (!allDone && iterations < maxIterations) {
      iterations++;
      this._iterations = iterations;
      // P1/L8：每轮以最新 plan 重算（replan 后新 steps 当轮即生效）
      maxIterations = resolveMaxIterations();

      // U-04：准入校验（含 replan 后的计划）——坏计划不进入执行。
      const admissionFailure = rejectUnadmittedPlan(
        this.requirePlan(),
        this.resolveMaxPlanSteps(),
        {
          taskId: this.taskId,
          planId: this.planId,
          savePlan: (p) => taskOrchestrator['savePlan']?.(p),
        }
      );
      if (admissionFailure) {
        failureReason = admissionFailure;
        break;
      }
      const roundStop = await runWithSettlementDeferred(
        this.requirePlan().id,
        () =>
          runWithPlanFileRound(
            this._sessionId,
            [this.isolation.workspace],
            this.planId ?? this.taskId,
            () => this.executeAllSteps()
          ),
        () =>
          reviewAndDecideRound(this.requirePlan(), {
            taskId: this.taskId,
            planId: this.planId,
            savePlan: (p) => taskOrchestrator['savePlan']?.(p),
            autoDecideStep: (stepId) => this.autoDecideStep(stepId),
          })
      );
      if (roundStop) {
        // 外部闸门（如等待审批）只退出循环，不记失败原因（与改造前一致）
        if (roundStop !== ROUND_STOP_EXTERNAL) failureReason = roundStop;
        break;
      }

      // 重新检查状态：所有步骤是否都为终态
      const latestPlan = this.requirePlan();
      const stepStatuses = latestPlan.steps.map((s) => ({
        id: s.id,
        status: s.status,
        decision: s.decision,
        retryCount: s.retryCount,
      }));
      const terminalStatuses = ['completed', 'failed', 'cancelled'] as const;
      allDone = latestPlan.steps.every((s) =>
        (terminalStatuses as readonly string[]).includes(s.status)
      );

      logger.info('[orchestrator] PDCA 迭代完成', {
        taskId: this.taskId,
        planId: this.planId,
        iteration: iterations,
        maxIterations,
        allDone,
        stepStatuses,
        hasRetry:
          !allDone &&
          latestPlan.steps.some(
            (s) => s.status === 'pending' && s.decision === undefined
          ),
      });

      // U-04（2026-10-17）：连续 N 轮指纹不变 ⇒ 硬停止（避免原地重试耗尽配额）。
      if (!allDone) {
        const fingerprint = computeProgressFingerprint(latestPlan);
        const previous = lastFingerprint;
        if (previous && previous === fingerprint) {
          stallRounds++;
        } else {
          stallRounds = 0;
          lastFingerprint = fingerprint;
        }
        if (
          previous &&
          shouldStopForStall(previous, fingerprint, stallRounds, stallThreshold)
        ) {
          stopPlanWithError({
            plan: latestPlan,
            savePlan: (p) => taskOrchestrator['savePlan']?.(p),
            taskId: this.taskId,
            planId: this.planId,
            code: 'PDCA_NO_PROGRESS',
            message: `PDCA 连续 ${stallRounds} 轮无进展，已硬停止`,
            category: ErrorCategory.OPERATION,
            severity: ErrorSeverity.HIGH,
            details: {
              iterations,
              stallRounds,
              stallThreshold,
              stepStatuses,
            },
            action: 'stallStop',
          });
          failureReason = 'PDCA_NO_PROGRESS';
          break;
        }
      } else {
        stallRounds = 0;
        lastFingerprint = '';
      }

      // P1-3（2026-08-31）：目标级收敛判定（对标 Hermes evaluate_after_turn）
      // 步骤全部终态后，用副模型确认"整体目标是否真正达成"；未收敛则阻止
      // "步骤全过但目标未实现"的假完成（转 failed，缺陷清单驱动增量 replan）。
      // PR-5（2026-10-23）：整段外移 `./lro/goalConvergence`（守住 R04-001 行数上限），
      // 语义逐字未变；宿主只按 `kind` 分派控制流。
      if (allDone) {
        const convergence = await runGoalConvergenceGate({
          taskId: this.taskId,
          planId: this.planId,
          sessionId: this._sessionId,
          plan: latestPlan,
          gate: this.goalEvaluateGate,
          ctx: { isolation: this.isolation, executor: this.executor },
          totalTokens: this._totalTokensTracked,
          turnsExtensions: this._turnsExtensions,
          startedAt: this._startedAt,
          setGoalEvaluation: (value) => {
            this._goalEvaluation = value;
          },
          resumeFromCheckpoint: (ck) => this.resumeFromCheckpoint(ck),
        });
        if (convergence.kind === 'replanned') return convergence.status;
        if (convergence.kind === 'pendingAcceptance') {
          // G5-D3（2026-11-18）：已执行待验收 —— **不进入终态裁决**（不置 completed/failed）。
          // 落 `decide` 相位（携带 running + acceptance=pending 的检查点），并发一条
          // 「⏸ 已执行，待验收」回执；用户经 `/resume` 重跑目标门收口。
          await this.setPhase('decide');
          emitPdcaPendingAcceptanceReceipt({
            taskId: this.taskId,
            sessionId: this._sessionId,
            plan: this.requirePlan(),
            hasPushChannel: Boolean(this._onTaskMessage),
          });
          logger.info('[orchestrator] PDCA 已执行待验收：保持 running', {
            taskId: this.taskId,
            planId: this.planId,
            iterations,
          });
          return this.getStatus();
        }
        if (convergence.kind === 'unconverged') {
          // 2026-11-07：不得把 `allDone` 改回 false（否则 escalate 的 replanPending 被终态覆盖，
          // 真机 `pdca_mw6cygbp`）⇒ 未收敛改由 `failureReason` 参与终态裁决。
          // 2026-11-08（真机 `pdca_mw7tuuy5`）：终态 detail 带上目标门的**可读原因**，
          // 否则用户只看到 `PDCA failed: PDCA_GOAL_NOT_CONVERGED` 这种错误码。
          failureReason = convergence.detail
            ? `${convergence.failureReason}: ${convergence.detail.slice(0, 200)}`
            : convergence.failureReason;
          break;
        }
      }

      if (!allDone) {
        // 有步骤需要重试；否则超过上限 ⇒ 保存现场后强制退出
        const maxIterationsFailure = enforceMaxIterations(
          latestPlan,
          iterations,
          maxIterations,
          stepStatuses,
          {
            taskId: this.taskId,
            planId: this.planId,
            savePlan: (p) => taskOrchestrator['savePlan']?.(p),
          }
        );
        if (maxIterationsFailure) {
          failureReason = maxIterationsFailure;
          break;
        }
      }
    }

    // PR-5（2026-10-23）：**步骤级审批挂起** ⇒ 早退，不落 completed/failed。
    // 判定放在终态裁决（含轮次上限、目标评估）之前：等审批既不是"完成"也不是"失败"。
    const suspendedStatus = await suspendPlanForApproval({
      taskId: this.taskId,
      planId: this.planId,
      plan: this.requirePlan(),
      setPhase: (phase) => this.setPhase(phase),
      persistCheckpoint: () => this._persistCheckpoint(),
      getStatus: () => this.getStatus(),
      hasPushChannel: Boolean(this._onTaskMessage),
    });
    if (suspendedStatus) return suspendedStatus;

    // 循环因轮次上限自然退出（仍有待重试步骤）同样属失败退出
    if (!allDone && !failureReason) {
      failureReason = 'PDCA_MAX_ITERATIONS';
      const cappedPlan = this.requirePlan();
      cappedPlan.status = 'failed';
      cappedPlan.completedAt = new Date().toISOString();
      taskOrchestrator['savePlan']?.(cappedPlan);
    }

    // ── 终态裁决（2026-10-17 根因修复）────────────────────────────
    // 旧实现：除中止外**一律**落 `setPhase('completed')` ⇒ 准入拒绝 / 停滞 /
    // 目标未收敛 / 超轮次 / escalate 在用户与上游（WorkItem、StageOrchestrator、
    // /goal list）眼里都是"成功"，且 escalate 写下的 replanPending 立即被覆盖失效。
    if (this.isolation.abortController.signal.aborted) {
      // 中止收尾——plan 置 aborted（不标 completed/failed）。
      // abort() 已完成 checkpoint/lifecycle/指标收尾，此处只返回状态。
      const abortedPlan = this.requirePlan();
      abortedPlan.status = 'aborted';
      abortedPlan.completedAt = new Date().toISOString();
      taskOrchestrator['savePlan']?.(abortedPlan);
      // U-02：用户中止 ⇒ 目标落 cancelled（避免目标长期 active 却被续接误唤醒）
      await settleGoalById({
        goalId: this._goalId,
        status: 'cancelled',
        reason: 'user_aborted',
      });
      return this.getStatus();
    }

    const finalPlan = this.requirePlan();
    // escalate 只在"全部步骤终态 + 某步决策为 escalate"时成立；中途失败一律 failed（不借 escalate 保留续跑）。
    let hasEscalated =
      allDone && finalPlan.steps.some((s) => s.decision === 'escalate');
    // 2026-11-09（真机 `pdca_mw81e4z5`）：`failed` 也是"终态" ⇒ 失败步骤必须参与终态裁决（见纯函数）。
    const outcome = decideTerminalOutcome({
      allDone,
      hasEscalated,
      failureReason,
      failedSteps: finalPlan.steps.filter((s) => s.status === 'failed'),
    });
    failureReason = outcome.failureReason;
    const succeeded = outcome.succeeded;
    finalPlan.status = succeeded ? 'completed' : 'failed';
    finalPlan.completedAt = new Date().toISOString();
    taskOrchestrator['savePlan']?.(finalPlan);
    taskOrchestrator.emitPlanSettled(finalPlan.id);

    // U-02（2026-10-19）：PDCA 终态 ↔ 目标状态（按 goalId 精确落定，无 goalId ⇒ no-op）。
    // escalate 属"未达成但可续跑"⇒ blocked（非终态，replan 后可继续）。
    await settleGoalById({
      goalId: this._goalId,
      status: hasEscalated ? 'blocked' : succeeded ? 'completed' : 'failed',
      reason: hasEscalated
        ? 'batch_blocked'
        : succeeded
          ? 'batch_completed'
          : 'batch_failed',
    });

    if (hasEscalated) {
      // PR5（#6）+ §60.4②（2026-11-10）：收尾与「同一缺陷重复 N 次即终止」闸门已外移
      // `./lro/escalationFinalize`（PR5 原语义不变：达上限 ⇒ replanPending=false 转人工）。
      const gate = await finalizeEscalation({
        taskId: this.taskId,
        sessionId: this._sessionId,
        goalId: this._goalId,
        escalations: this._lastEscalations,
        setPhase: (phase) => this.setPhase(phase),
      });
      if (gate.stoppedByDefectRepeat) {
        // 缺陷反复重现 ⇒ 不再 replan：按"失败收尾"给结论（目标已在闸门内改落 failed）
        hasEscalated = false;
        failureReason = gate.failureReason ?? 'PDCA_DEFECT_REPEATED';
      }
    } else if (!succeeded) {
      await this.setPhase('failed');
    }

    if (!succeeded) {
      return this.finalizeFailedPdca(failureReason, hasEscalated);
    }

    // 生成审计报告
    await this.setPhase('completed');
    this.auditReport = this.generateReport();
    this.persistAuditReport(this.auditReport);
    this._recordLifecycle(
      'finalized',
      TaskStatus.COMPLETED,
      'PDCA completed',
      'loop_completed'
    );
    // S2（2026-08-13）：阶段边界落库 goal_metrics（row_type='stage'）
    // T-②02：落库后读回按 turn 预算消耗速率判定目标偏差（顺序保证见 _evaluateGoalDeviation）
    void this._recordGoalStageMetric('pdca_completed').then(() =>
      this._evaluateGoalDeviation()
    );
    // 3-1（2026-09-03）：PDCA 完成 → 轻量记忆回写（复盘决策入长期记忆，供跨会话 recall）
    this._persistMemoryFromAudit('completed');
    // 方向4（2026-09-03）：终态落评估样例（任务级评估集）
    this._persistReviewSample('pdca_completed');
    // T-②06：终态收口点触发经验自动演化（聚合式；防抖见 AdaptationEvolutionService）
    this._runAdaptationEvolution();

    // §5 P2: 任务完成事件广播（前端按 sessionId 过滤渲染）
    const _finalStatus = this.getStatus();
    void this._emitTaskEvent('task:completed', {
      sessionId: this._sessionId ?? '',
      planId: this.planId,
      status: _finalStatus.phase,
    });
    // OBS（M1b）：经典链终态 → pdca:stage:complete（独立通道，非会话消息）
    void emitPdcaLiveEvent(
      'pdca:stage:complete',
      {
        taskId: this.taskId,
        planId: this.planId ?? undefined,
        sessionId: this._sessionId ?? '',
      },
      {
        stage: 'execute',
        status: 'completed',
        tokenCost: this._totalTokensTracked,
        message: 'PDCA 完成',
      }
    );

    return _finalStatus;
  }

  /**
   * 失败/升级终态收尾（2026-10-17 根因修复）。
   *
   * 旧实现把所有非中止出口都当成功收尾 ⇒ 失败被伪装为"已完成"。
   * 本方法只做失败语义：审计落盘 + FAILED 生命周期 + 失败事件；
   * **不**写"已完成"记忆与完成样例（CS04：不制造假成果）。
   */

  async abort(): Promise<void> {
    this.isolation.abort('User aborted');
    // 2026-10-17 修复：内存 phase 同步终态。原实现只写 checkpoint，
    // `getStatus()`（读 this.phase）在中止后仍显示 execute/review ⇒ 上游以为任务仍在跑。
    this.phase = 'abort';
    const plan = this.planId
      ? taskOrchestrator.getPlan(this.planId)
      : undefined;
    if (plan) {
      auditPlanStatusChange(plan, 'aborted', 'lro_abort');
      plan.status = 'aborted';
      plan.completedAt = plan.completedAt ?? new Date().toISOString();
      taskOrchestrator['savePlan']?.(plan);
    }
    // 2026-10-17 修复：并行批次可能有多个在飞私有 loop ⇒ **逐个**中止
    // （原单槽 `_currentLoop` 只覆盖最后一个，其余继续真实模型调用/工具执行）。
    for (const loop of this.stepLoops) {
      try {
        void loop.abort();
      } catch (err) {
        void handleError(err, {
          module: 'tasks:longRunning',
          action: 'abortActiveLoop',
          context: { taskId: this.taskId },
        });
      }
    }
    this.stepLoops.clear();
    this._recordLifecycle(
      'finalized',
      TaskStatus.FAILED,
      'Aborted by user',
      'loop_aborted'
    );
    // Gap D（1-0c，2026-09-03）：中止必须落 checkpoint 终态 —— 原实现仅落库 goal_metrics、不写 checkpoint ⇒ phase 停留中止前值，/goal list（按 phase∈completed/failed/abort 过滤）不过滤、scan 不回收该任务。
    // 注：LRTO.PdcaPhase 不含 'abort'（bridge 层类型含），此处直接写 checkpoint 文件；`hasPush` 决定是否补中止回执。
    const hasPush = Boolean(this._onTaskMessage);
    await writeAbortCk(
      this.taskId,
      () => this.generateReport(),
      hasPush,
      this._demand
    );
    await syncPdcaWorkItemStatus(this.taskId, 'abort');
    // S2（2026-08-13）：中止路径同样落库（超时/失败节点）
    // T-②02：同上，中止路径也做偏差判定（不因中止跳过可观测面）
    void this._recordGoalStageMetric('pdca_aborted').then(() =>
      this._evaluateGoalDeviation()
    );
    // 3-1（2026-09-03）：PDCA 中止 → 轻量记忆回写（记录已执行部分与中止状态）
    this._persistMemoryFromAudit('aborted');
    // 方向4（2026-09-03）：终态落评估样例（任务级评估集）
    this._persistReviewSample('pdca_aborted');
    // T-②06：中止路径同样触发演化（不因中止跳过可观测/演化面）
    this._runAdaptationEvolution();
    // OBS（M2）：中止/取消 → pdca:stage:complete（status cancelled，独立通道；
    // 会话摘要落盘按设计只在终态——此处为纯实时事件，摘要由消费端/UI 决定）
    void emitPdcaLiveEvent(
      'pdca:stage:complete',
      {
        taskId: this.taskId,
        planId: this.planId ?? undefined,
        sessionId: this._sessionId ?? '',
      },
      {
        stage: 'execute',
        status: 'cancelled',
        tokenCost: this._totalTokensTracked,
        message: '用户中止',
      }
    );
  }

  /**
   * S2（2026-08-13）：阶段边界落库 goal_metrics（row_type='stage'，P1-5 §5 S2 + StageOrchestrator §4.6）
   * 仅在真实任务完成/中止时记录；写入失败不阻断主流程（fire-and-forget + handleError 降级日志）。
   */
}

/** 活跃的 PDCA 编排器实例 */

/** 编排器最大存活时间（24h），超时自动清理 */
const ORCHESTRATOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 定时清理过期编排器（每 30 分钟） */
setInterval(
  () => {
    const now = Date.now();
    for (const [taskId, orchestrator] of activeOrchestrators) {
      const lifecycle = (orchestrator as any).lifecycle;
      const lastActivity = lifecycle?.getLastActivityTime?.();
      if (lastActivity && now - lastActivity > ORCHESTRATOR_MAX_AGE_MS) {
        logger.warn('Orchestrator exceeded max age, auto-disposing', {
          taskId,
          lastActivity,
          ageMs: now - lastActivity,
        });
        orchestrator.dispose();
      }
    }
  },
  30 * 60 * 1000
).unref();

/** 步骤 TAORLoop 工厂：实现与注册点已外移到 `./lro/stepLoopFactory`（公开面保持不变） */
export {
  setStepLoopFactory,
  type StepLoopFactory,
} from './lro/stepLoopSupport.js';

export function getOrCreateOrchestrator(
  taskId: string
): LongRunningTaskOrchestrator {
  let orchestrator = activeOrchestrators.get(taskId) as
    | LongRunningTaskOrchestrator
    | undefined;
  if (!orchestrator) {
    orchestrator = new LongRunningTaskOrchestrator(taskId);
    // 工厂可用 ⇒ 步骤走 TAOR 分支（真实工具执行）；否则回退默认 executor（纯文本）
    const factory = getStepLoopFactory();
    if (factory) {
      orchestrator.setTAORLoopFactory(factory);
    }
    activeOrchestrators.set(taskId, orchestrator);
  }
  return orchestrator;
}

export function getOrchestrator(
  taskId: string
): LongRunningTaskOrchestrator | undefined {
  return activeOrchestrators.get(taskId) as
    | LongRunningTaskOrchestrator
    | undefined;
}

export function getAllOrchestrators(): LongRunningTaskOrchestrator[] {
  return Array.from(
    activeOrchestrators.values()
  ) as LongRunningTaskOrchestrator[];
}
