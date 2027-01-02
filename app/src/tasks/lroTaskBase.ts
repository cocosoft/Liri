/**
 * LongRunningTaskOrchestrator 计划执行/复核/恢复基类（P3-3 #1824/#1828 自 LongRunningTaskOrchestrator.ts 抽出）
 */
import { getRuntimeConfig } from '@openliri/infra/config';
import { taskOrchestrator } from './TaskOrchestrator';
import { emitPdcaLiveEvent } from './PdcaLiveEvents';
import type { Plan, PlanStep } from './TaskOrchestrator';
import type { PlanDraft } from './planOutputParser';
import { TaskStatus } from './types';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import type { LifecycleEvent, LifecyclePhase } from './LifecycleTracker';
import {
  createAgentIsolation,
  throwIfAborted,
  registerIsolationToScope,
  alignTaskWorkspace,
} from '@modules/agent';
import type { PlanReview, ReviewDecision } from './PlanReview';
import { TAORLoop } from '@modules/query';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import {
  syncPdcaWorkItemStatus,
  readPdcaCheckpoint,
} from './PdcaWorkItemBridge';
import type { ToolUseContext } from '../tools/types/Tool.js';
import {
  groupStepsByDependency,
  repairAcceptanceCriteria,
  repairPlanJson,
  type PlannerRepairDeps,
} from './lro/plannerSupport.js';
import { runPlanPhase } from './lro/planPhase.js';
import {
  readBackWrittenArtifacts,
  recordEscalation,
  type StepArtifactsDeps,
} from './lro/stepArtifacts.js';
import {
  autoDecideStep,
  buildReviewGateContext,
  decideStep,
  reviewStep,
  type StepReviewDecideDeps,
} from './lro/stepReviewDecide.js';
import {
  executeSingleStep,
  type StepExecutionDeps,
} from './lro/stepExecution.js';
import { resumeFromCheckpoint } from './lro/resumeFromCheckpoint.js';
import {
  resumeSuspendedSteps,
  shouldStopForPendingApproval as stopOnPending,
  suspendPlanForApproval,
} from './lro/stepSuspension.js';
import type {
  PdcaStatus,
  PdcaMetrics,
  ExecutorFn,
  RoleConfig,
  TaskMessage,
  EscalationRecord,
} from './lro/contracts.js';
import {
  emitTaskEvent,
  createToolContext,
  emitTaskMessage,
} from './lro/taskMessaging.js';
import {
  clearApprovedBlockedCommand,
  createTaskBlockedCommandLedger,
  type BlockedCommandEntry,
} from './lro/blockedCommandLedger.js';
import { resolveCommandPolicyVersion } from './lro/commandPolicyVersion.js';
import type { TaskPolicySnapshot } from './lro/policySnapshot.js';
import {
  captureTaskPolicySnapshot,
  replayTaskPolicySnapshot,
} from './lro/policySnapshotWiring.js';
import { budgetStopped } from './lro/failureRecovery.js';
import { flushSupplements } from './lro/stepLoopSupport.js';
import {
  planTurnsExtensionDecision,
  shouldReRollExtendedStep,
  shouldAutoApprovePlan,
  decideTerminalOutcome,
} from './lro/pureDecisions.js';
import { LongRunningTaskOrchestratorBase } from './lroBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:longRunning');

export abstract class LongRunningTaskOrchestratorTaskBase extends LongRunningTaskOrchestratorBase {
  protected abstract _runExecuteDecideLoop(): Promise<PdcaStatus>;

  async executePlanPhase(
    description: string,
    sessionId: string
  ): Promise<Plan> {
    return runPlanPhase(description, sessionId, {
      taskId: this.taskId,
      isolation: this.isolation,
      demand: this._demand,
      setPhase: (phase) => this.setPhase(phase),
      recordLifecycle: (phase, status, detail) =>
        this._recordLifecycle(phase as LifecyclePhase, status, detail),
      lastEscalations: this._lastEscalations,
      executor: this.executor,
      resolveWorkspaceId: (sid) => taskOrchestrator.resolveWorkspaceId(sid),
      // 透传全部参数（含 P0-1 expectedArtifacts）；Rest 参数避免与 createPlan 签名漂移
      createPlan: (...args) => taskOrchestrator.createPlan(...args),
      setPlanId: (planId) => {
        this.planId = planId;
      },
    });
  }

  // ─── Phase 2: EXECUTE ──────────────────────────────

  async executeAllSteps(): Promise<Plan> {
    throwIfAborted(this.isolation);
    if (!this.planId) throw new Error('No plan created');

    await this.setPhase('execute');
    const plan = taskOrchestrator.preparePlanForExecution(this.planId);
    // D2（M3，2026-08-13）：无依赖步骤批次并行（依赖 step.dependsOn 拓扑分组）
    const batches = groupStepsByDependency(plan.steps);
    for (const batch of batches) {
      if (this.isolation.abortController.signal.aborted) break;

      // 依赖失败阻断（与 PlanDrivenLoop 的 computeTopoSkips 同语义）：
      // 前置步骤 failed/cancelled ⇒ 后继不得基于失败输入"成功"，直接终态为 cancelled。
      const blocked = batch.filter((s) =>
        (s.dependsOn ?? []).some((depId) => {
          const dep = plan.steps.find((p) => p.id === depId);
          return (
            // B8（§5-3）：本轮已因日预算停止 ⇒ 不阻断（后继保持 pending，续跑才有候选）
            !budgetStopped(plan) &&
            !!dep &&
            (dep.status === 'failed' || dep.status === 'cancelled')
          );
        })
      );
      for (const s of blocked) {
        s.status = 'cancelled';
        s.error = `[DEPENDENCY_BLOCKED] 前置步骤未成功（${(s.dependsOn ?? []).join(', ')}）`;
        logger.warn('[orchestrator] 前置步骤未成功，跳过本步', {
          taskId: this.taskId,
          stepId: s.id,
          stepDesc: s.description.slice(0, 60),
          dependsOn: s.dependsOn,
        });
      }
      if (blocked.length > 0) await this._persistCheckpoint();

      const runnable = batch.filter(
        (s) =>
          s.status !== 'completed' &&
          s.status !== 'failed' &&
          s.status !== 'cancelled'
      );
      if (runnable.length === 0) continue;

      // 并行前提：每步独立 TAORLoop 实例（工厂注入），杜绝共享实例状态串扰
      const canParallel = runnable.length > 1 && !!this.taorLoopFactory;
      if (canParallel) {
        logger.info('[orchestrator] 无依赖步骤批次并行执行', {
          taskId: this.taskId,
          batchSize: runnable.length,
          stepIds: runnable.map((s) => s.id),
        });
        await Promise.allSettled(
          runnable.map((s) => this.executeSingleStep(s, plan))
        );
      } else {
        for (const step of runnable) {
          if (this.isolation.abortController.signal.aborted) break;
          await this.executeSingleStep(step, plan);
        }
      }
      if (stopOnPending('batch', this.taskId, this.planId, plan)) break;
    }

    // 中止：**不得**推进到 review（否则 phase=review 会覆盖 abort 终态，
    // 使 getStatus()/checkpoint 显示"仍在执行"）
    if (this.isolation.abortController.signal.aborted) {
      await this._persistCheckpoint();
      return plan;
    }

    // 检查全部完成
    await this.setPhase('review');
    // OBS/C3（2026-09-06）：链条 C 阶段广播——此前 review/decide 从不发 pdca:stage 事件，
    // 前端 C/A 胶囊永不亮（快路径单步无审查属设计；经典链须能显示）
    void emitPdcaLiveEvent(
      'pdca:stage:phase',
      {
        taskId: this.taskId,
        planId: this.planId ?? undefined,
        sessionId: this._sessionId ?? '',
      },
      {
        stage: 'review',
        status: 'running',
        message: '步骤审查与决策',
        // 进度口径：真正终态为 completed 的步骤数（此前误用 stepDurations.size —— 步骤**开始**即计入）
        completedSteps: plan.steps.filter((s) => s.status === 'completed')
          .length,
        totalSteps: plan.steps.length,
      }
    );
    return taskOrchestrator.getPlan(this.planId)!;
  }

  /** U-22/S1：planner 修复依赖（每次调用重建，全部为轻量引用） */
  protected plannerRepairDeps(): PlannerRepairDeps {
    return {
      taskId: this.taskId,
      executor: this.executor,
      isolation: this.isolation,
    };
  }

  /**
   * §5 P2: 任务事件广播（/v1/events 常驻事件总线，前端 sseService.on 订阅）
   * 动态 import 避免启动期循环依赖；广播失败不影响任务执行
   */
  protected async _emitTaskEvent(
    event: 'task:progress' | 'task:completed' | 'task:error',
    payload: Record<string, unknown>
  ): Promise<void> {
    // spec §44：实现外迁 `./lro/taskMessaging`；此处仅注入宿主状态（调用点不变）
    await emitTaskEvent(this.taskId, event, payload);
  }

  protected _createToolContext(): ToolUseContext {
    return createToolContext({
      abortController: this.isolation.abortController,
      sessionId: this._sessionId,
      workspace: this.isolation.workspace,
    });
  } /** Planner JSON 修复重问（U-22/S1 外移；实现在 `./lro/plannerSupport`）。 */
  protected async _repairPlanJson(
    description: string,
    originalOutput: string,
    reason: string
  ): Promise<PlanDraft | undefined> {
    return repairPlanJson(
      this.plannerRepairDeps(),
      description,
      originalOutput,
      reason
    );
  } /** 验收标准一次纠正（U-22/S1 外移；实现在 `./lro/plannerSupport`）。 */
  protected async _repairAcceptanceCriteria(
    description: string,
    steps: readonly string[],
    offending: readonly string[]
  ): Promise<string[] | undefined> {
    return repairAcceptanceCriteria(
      this.plannerRepairDeps(),
      description,
      steps,
      offending
    );
  } /** 写后读回（U-22/S1 外移；实现在 `./lro/stepArtifacts`）。 */
  protected async _readBackWrittenArtifacts(
    written: ReadonlySet<string>,
    alreadyRead: ReadonlySet<string>
  ): Promise<string> {
    return readBackWrittenArtifacts(
      this.stepArtifactsDeps(),
      written,
      alreadyRead
    );
  }

  /** U-22/S1：步骤产物依赖（每次调用重建；缺陷清单与宿主共享） */
  protected stepArtifactsDeps(): StepArtifactsDeps {
    return {
      taskId: this.taskId,
      createToolContext: () => this._createToolContext(),
      persistCheckpoint: () => this._persistCheckpoint(),
      lastEscalations: this._lastEscalations,
    };
  }

  protected _emitTaskMessage(msgs: TaskMessage[]): void {
    emitTaskMessage({
      taskId: this.taskId,
      sessionId: this._sessionId,
      onTaskMessage: this._onTaskMessage,
      msgs,
    });
  }

  /** U-22/S2b（2026-10-17）：实现外移 `./lro/stepExecution`；此处仅注入宿主状态。 */
  protected async executeSingleStep(step: PlanStep, plan: Plan): Promise<void> {
    await executeSingleStep(step, plan, this.stepExecutionDeps());
  }

  /** U-22/S2b：步骤执行依赖（每次调用重建；可变状态经共享引用/回调回写宿主） */
  protected stepExecutionDeps(): StepExecutionDeps {
    return {
      taskId: this.taskId,
      isolation: this.isolation,
      executor: this.executor,
      createToolContext: () => this._createToolContext(),
      getSharedLoop: () => this.taorLoop,
      hasStepLoopFactory: !!this.taorLoopFactory,
      createStepLoop: (taskId, opts) =>
        this.taorLoopFactory ? this.taorLoopFactory(taskId, opts) : undefined,
      registerStepLoop: (loop) => {
        this.stepLoops.add(loop);
        flushSupplements(this._sessionId, loop);
        return () => {
          this.stepLoops.delete(loop);
        };
      },
      stepTurnsMultiplier: this._stepTurnsMultiplier,
      stepDurations: this.stepDurations,
      addTotalTokens: (tokens) => {
        this._totalTokensTracked += tokens;
      },
      readBackWrittenArtifacts: (written, alreadyRead) =>
        this._readBackWrittenArtifacts(written, alreadyRead),
      recordEscalation: (s) => this._recordEscalation(s),
      emitTaskMessage: (msgs) => this._emitTaskMessage(msgs),
      recordLifecycle: (phase, status, detail) =>
        this._recordLifecycle(phase, status, detail),
      persistCheckpoint: () => this._persistCheckpoint(),
      getPlanId: () => this.planId,
      getSessionId: () => this._sessionId,
      // LRO-13：阻塞命令台账（步首取策略版本 ⇒ 规则/姿态变化下一步生效，不进工具热路径）
      blockedCommands: this._blockedCommandLedger(
        resolveCommandPolicyVersion()
      ),
    };
  }

  /** LRO-13：台账读写面（门槛/裁剪/日志见 `lro/blockedCommandLedger`；策略版本步首取定） */
  protected _blockedCommandLedger(policyVersion: string) {
    return createTaskBlockedCommandLedger({
      taskId: this.taskId,
      policyVersion,
      getEntries: () => this._blockedCommands,
      setEntries: (value) => {
        this._blockedCommands = value;
      },
    });
  } /** Phase 3: REVIEW（U-22/S3 外移；实现在 `./lro/stepReviewDecide`）。 */
  async reviewStep(stepId: string): Promise<PlanReview> {
    const result = reviewStep(stepId, this.stepReviewDeps());
    return result;
  }

  async reviewAllSteps(): Promise<PlanReview[]> {
    if (!this.planId) throw new Error('No plan created');

    const plan = taskOrchestrator.getPlan(this.planId)!;
    const reviews: PlanReview[] = [];

    for (const step of plan.steps) {
      if (step.status !== 'completed') continue;

      const review = await this.reviewStep(step.id);
      reviews.push(review);
    }

    return reviews;
  } /** Phase 4: DECIDE（U-22/S3 外移；实现在 `./lro/stepReviewDecide`）。 */
  async decideStep(stepId: string, decision: ReviewDecision): Promise<void> {
    const result = decideStep(stepId, decision, this.stepReviewDeps());
    return result;
  } /** escalate 缺陷捕获（U-22/S1 外移；实现在 `./lro/stepArtifacts`）。 */
  protected async _recordEscalation(step: PlanStep): Promise<void> {
    return recordEscalation(this.stepArtifactsDeps(), step);
  } /** 自动决策（U-22/S3 外移；实现在 `./lro/stepReviewDecide`）。 */
  async autoDecideStep(stepId: string): Promise<ReviewDecision> {
    const result = autoDecideStep(stepId, this.stepReviewDeps());
    return result;
  }

  // ─── 全流程自动化 ───────────────────────────────────

  /**
   * 运行完整 PDCA 流程：Plan → Execute → Review → Decide
   * 自动循环直到所有步骤完成或失败。
   */
  async runFullPdca(
    description: string,
    sessionId: string,
    opts?: {
      requirePlanApproval?: boolean;
      /** §5 P1: 任务消息回写回调（ChatManager._launchImplicitPdca 注入） */
      onTaskMessage?: (sessionId: string, msgs: TaskMessage[]) => void;
      /** U-02：`/goal start` 创建的目标 id（终态按 id 落定目标状态） */
      goalId?: string;
      /** P2（§3.3）：阶段链继承的快照（缺省 ⇒ 本任务自行采样） */
      policySnapshot?: TaskPolicySnapshot;
      /** B2：demand 会话 —— 验收标准前置 + 不等待计划审批（无人在环） */
      demand?: boolean;
    }
  ): Promise<PdcaStatus> {
    // §5 P1: 记录回写目标会话与回调，供 executeSingleStep 使用
    this._sessionId = sessionId;
    alignTaskWorkspace(this.isolation, this.taskId, sessionId);
    this._goalId = opts?.goalId;
    this._onTaskMessage = opts?.onTaskMessage;
    this._startedAt = Date.now();
    this._demand = opts?.demand === true;
    const requireApproval = this._demand
      ? false
      : (opts?.requirePlanApproval ?? false);
    // P2（§3.3）：任务启动即采样策略快照（子任务继承父链快照，不各自重新采样）
    captureTaskPolicySnapshot(
      this.taskId,
      sessionId,
      (s) => {
        this._policySnapshot = s;
      },
      opts?.policySnapshot
    );

    logger.info('[orchestrator] runFullPdca 开始', {
      taskId: this.taskId,
      sessionId,
      hasTAORLoop: !!this.taorLoop,
      hasOnTaskMessage: !!opts?.onTaskMessage,
      requireApproval,
      descPreview: description.slice(0, 80),
    });

    // Plan
    const plan = await this.executePlanPhase(description, sessionId);
    await this.setPhase('plan');
    // OBS/C3（2026-09-06）：链条 P 阶段 start 广播（快路径由 PlanDrivenLoop 发；链条补位）
    void emitPdcaLiveEvent(
      'pdca:stage:start',
      {
        taskId: this.taskId,
        planId: this.planId ?? undefined,
        sessionId,
      },
      { stage: 'plan', status: 'started', totalSteps: plan.steps.length }
    );

    // 计划前置审批：在 EXECUTE 前插入审批断点
    if (requireApproval) {
      // U-02（2026-10-19）：无人值守模式 ⇒ 计划自动通过。
      // `UnattendedModeManager` 文档早已承诺该语义，但主路径此前未接线 ⇒ 全自动流程
      // 仍会停在审批点。动态导入避免 tasks ↔ runtime 的静态环。
      const { unattendedMode } =
        await import('@openliri/service/runtime/UnattendedModeManager');
      if (
        shouldAutoApprovePlan(
          requireApproval,
          unattendedMode.shouldAutoApprove()
        )
      ) {
        logger.info(
          '[orchestrator] 无人值守模式：计划自动通过（跳过审批断点）',
          {
            taskId: this.taskId,
            planId: this.planId,
            stepCount: plan.steps.length,
          }
        );
      } else {
        await this.setPhase('plan_pending');

        // 提交到 Inbox
        const planSummary = plan.steps
          .map((s, i) => `  ${i + 1}. ${s.description}`)
          .join('\n');
        const inboxItem = await inboxManager.submit({
          sessionId,
          type: 'approval',
          title: `PDCA 计划审批: ${description.substring(0, 50)}`,
          message: `目标: ${description}\n\n步骤:\n${planSummary}\n\n共 ${plan.steps.length} 步`,
          options: ['approve', 'reject', 'modify'],
          offlineCapable: true,
          source: 'pdca',
          metadata: { planId: this.planId, taskId: this.taskId, description },
        });

        logger.info('Plan submitted for approval', {
          taskId: this.taskId,
          planId: this.planId,
          inboxId: inboxItem.id,
        });

        return {
          taskId: this.taskId,
          planId: this.planId!,
          phase: 'plan_pending',
          plan,
          awaitUserDecision: true,
          decisionPrompt: `计划已生成，等待审批。\n\n用 /goal approve ${this.taskId} 批准，或 /goal reject ${this.taskId} 拒绝。\nInbox ID: ${inboxItem.id}`,
          lifecycle: this.lifecycle.getHistory(),
        };
      }
    }

    return this._runExecuteDecideLoop();
  }

  // ─── 报告 ───────────────────────────────────────────
  /** 报告投影所需的宿主状态只读快照（spec §46） */

  clearBlockedCommand(command: string): number {
    return clearApprovedBlockedCommand({
      taskId: this.taskId,
      command,
      entries: this._blockedCommands,
      setEntries: (value) => {
        this._blockedCommands = value;
      },
      // 落盘：否则重启后旧结论复活（失败不阻断，续跑自身也会写检查点）
      persist: () => void this._persistCheckpoint().catch(() => {}),
    });
  }

  /**
   * 审批通过后从 plan_pending 阶段恢复执行
   * 继续 PDCA 的 EXECUTE → REVIEW → DECIDE 循环
   *
   * L3（跨重启）：进程重启后新实例 phase 为默认值（'plan'），若 checkpoint
   * 持久化了 plan_pending（审批挂起），先经 resumeFromCheckpoint 恢复再审批，
   * 否则抛 PDCA_NOT_PENDING（原实现跨重启后审批恢复必然失败）。
   */
  async resumeAfterApproval(sessionId: string): Promise<PdcaStatus> {
    // PR-5（2026-10-23）：**步骤级审批挂起**（stage_awaiting_approval）——
    // 把挂起步骤置回 pending（清 decision，保留证据），再复用统一执行循环续跑。
    if (this.phase === 'stage_awaiting_approval') {
      const resumed = resumeSuspendedSteps(this.requirePlan());
      if (resumed.length === 0) {
        throw new AppError(
          'Orchestrator is not awaiting step approval',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          'PDCA_NOT_PENDING'
        );
      }
      await this.setPhase('execute');
      await this._persistCheckpoint();
      logger.info('Step approval granted, resuming PDCA execution', {
        taskId: this.taskId,
        planId: this.planId,
        sessionId,
        resumedSteps: resumed,
      });
      return this._runExecuteDecideLoop();
    }

    // 跨重启：内存无 phase ⇒ 按 checkpoint 恢复。
    // - stage_awaiting_approval：恢复后直接续跑并返回（本次批准即恢复信号）；
    // - plan_pending：恢复为等待计划审批，随后走下方「批准 → execute」旧路径。
    if (this.phase !== 'plan_pending') {
      const ck = await readPdcaCheckpoint(this.taskId);
      if (ck?.phase === 'stage_awaiting_approval') {
        return this.resumeFromCheckpoint(ck as Record<string, unknown>);
      }
      if (ck?.phase !== 'plan_pending') {
        throw new AppError(
          'Orchestrator is not in plan_pending phase',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          'PDCA_NOT_PENDING'
        );
      }
      await this.resumeFromCheckpoint(ck as Record<string, unknown>);
    }

    await this.setPhase('execute');
    logger.info('Plan approved, resuming PDCA execution', {
      taskId: this.taskId,
      planId: this.planId,
    });

    // 继续 EXECUTE → REVIEW → DECIDE 循环（复用统一执行循环，P0 抽取去重）
    return this._runExecuteDecideLoop();
  }

  /**
   * P1-2（2026-08-31）：turn 预算上限解析（L8 抽公共函数，2026-09-06）——
   * 动态兜底（步骤数*5，最少 20）防误杀；显式配置 TASK_GOAL_MAX_TURNS 时优先作硬上限。
   */
  protected _resolvePdcaMaxIterations(stepCount: number): number {
    const dynamicMax = Math.max(20, stepCount * 5);
    const configuredMax =
      Number(getRuntimeConfig<string>('tasks.goalMaxTurns')) || 0;
    return configuredMax > 0 ? configuredMax : dynamicMax;
  }

  /** U-04：计划步骤数上限（默认 10，`TASK_GOAL_MAX_STEPS` 可覆盖）。 */
  protected resolveMaxPlanSteps(): number {
    const raw = Number(getRuntimeConfig<string>('tasks.goalMaxSteps')) || 0;
    return raw > 0 ? raw : 10;
  }

  /** U-04：连续无进展轮数阈值（默认 3，`TASK_GOAL_STALL_ROUNDS` 可覆盖）。 */
  protected resolveStallRounds(): number {
    const raw = Number(getRuntimeConfig<string>('tasks.goalStallRounds')) || 0;
    return raw > 0 ? raw : 3;
  }

  /**
   * P0(M2/M9)：统一 EXECUTE→REVIEW→DECIDE 循环（`runFullPdca` / `resumeAfterApproval` /
   * `resumeFromCheckpoint` 三条入口共用，原为重复实现）。
   * 1-1e：单轮内按依赖拓扑批次执行（批内并行、批间串行），轮尾**批量** review/decide；
   * 仅 `completed && !decision` 的步骤参与（幂等）。需多轮 = review 判 retry（清 decision
   * 并置回 pending）或 escalate 后 replan；收敛有界（每步 ≤ maxRetries，受 maxIterations 兜底）。
   * ⚠ 勿假设"每步执行完立即 Review"（决策在轮尾，时机随批次漂移）。
   */

  protected async finalizeFailedPdca(
    failureReason: string | null,
    hasEscalated: boolean
  ): Promise<PdcaStatus> {
    const failedStatus = this.getStatus();
    this.auditReport = this.generateReport();
    this.persistAuditReport(this.auditReport);
    this._recordLifecycle(
      'finalized',
      TaskStatus.FAILED,
      hasEscalated
        ? 'PDCA escalated (replan pending)'
        : `PDCA failed: ${failureReason ?? 'unknown'}`,
      hasEscalated ? 'loop_blocked' : 'loop_error'
    );
    void this._recordGoalStageMetric('pdca_failed').then(() =>
      this._evaluateGoalDeviation()
    );
    void this._emitTaskEvent('task:error', {
      sessionId: this._sessionId ?? '',
      planId: this.planId,
      status: failedStatus.phase,
      reason: hasEscalated ? 'escalated' : failureReason,
    });
    void emitPdcaLiveEvent(
      'pdca:stage:complete',
      {
        taskId: this.taskId,
        planId: this.planId ?? undefined,
        sessionId: this._sessionId ?? '',
      },
      {
        stage: 'execute',
        status: 'failed',
        tokenCost: this._totalTokensTracked,
        message: hasEscalated
          ? 'PDCA escalate（待 replan）'
          : `PDCA 失败：${failureReason ?? 'unknown'}`,
      }
    );
    return failedStatus;
  }

  /**
   * 从 checkpoint 跨重启恢复（U-22/S1 外移；实现在 `./lro/resumeFromCheckpoint`）。
   */

  async resumeFromCheckpoint(ck: Record<string, unknown>): Promise<PdcaStatus> {
    return resumeFromCheckpoint(ck, {
      taskId: this.taskId,
      executePlanPhase: (description, sessionId) =>
        this.executePlanPhase(description, sessionId),
      runExecuteDecideLoop: () => this._runExecuteDecideLoop(),
      getStatus: () => this.getStatus(),
      setPhase: (phase) => this.setPhase(phase),
      recordLifecycle: (phase, status, detail) =>
        this._recordLifecycle(phase as LifecyclePhase, status, detail),
      persistCheckpoint: () => this._persistCheckpoint(),
      setDemand: (demand) => {
        this._demand = demand;
      },
      resolveWorkspaceId: (sessionId) =>
        taskOrchestrator.resolveWorkspaceId(sessionId),
      createPlan: (
        description,
        steps,
        sessionId,
        existingTaskIds,
        acceptanceCriteria,
        workspaceId
      ) =>
        taskOrchestrator.createPlan(
          description,
          steps,
          sessionId,
          existingTaskIds,
          acceptanceCriteria,
          workspaceId
        ),
      getLastEscalations: () => this._lastEscalations,
      getIsolation: () => this.isolation,
      setLastEscalations: (value) => {
        this._lastEscalations = value;
      },
      getTurnsExtensions: () => this._turnsExtensions,
      setTurnsExtensions: (value) => {
        this._turnsExtensions = value;
      },
      getStepTurnsMultiplier: () => this._stepTurnsMultiplier,
      setStepTurnsMultiplier: (value) => {
        this._stepTurnsMultiplier = value;
      },
      setPlanId: (planId) => {
        this.planId = planId;
      },
      setSessionId: (sessionId) => {
        this._sessionId = sessionId;
      },
      setTotalTokensTracked: (value) => {
        this._totalTokensTracked = value;
      },
      setStartedAt: (value) => {
        this._startedAt = value;
      },
      // 2026-11-08：恢复已执行轮次（循环起点随之延续，接口不再把"第 N 轮"显示成"第 1 轮"）
      setLoopIteration: (value) => {
        this._iterations = value;
      },
      // LRO-13：恢复阻塞命令台账（续跑短路依据）
      setBlockedCommands: (value) => {
        this._blockedCommands = value;
      },
      // P2（§3.3）：恢复时重放策略快照（缺失 ⇒ 保守降级 ask）
      replayPolicySnapshot: (sessionId, raw) =>
        this._replayPolicySnapshot(sessionId, raw),
      setMemoryPhase: (p) => {
        this.phase = p;
      },
    }) as Promise<PdcaStatus>;
  }

  /**
   * 获取 Plan，若已被外部删除则自动 dispose 并抛错
   */
}
