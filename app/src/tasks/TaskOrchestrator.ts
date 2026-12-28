/**
 * TaskOrchestrator - 任务计划编排器
 *
 * 职责：
 * 1. 计划生成：接收描述 + 步骤列表，创建 Plan 对象并注册 Task 到 TaskRegistry
 * 2. 计划持久化：Plan 元数据持久化到 app/data/plans/
 * 3. 步骤协调：提供步骤状态管理（pending → running → completed/failed）
 * 4. 进度追踪：查询计划整体进度、按状态分组
 * 5. 中断管理：终止所有活跃计划
 *
 * TaskOrchestrator 管理 Plan 元数据层（步骤描述、状态、结果），
 * 而 TaskRegistry 管理实际 BaseTask 生命周期。
 * 两者通过 taskId ↔ stepId 的映射关联。
 */
import type { ToolOutcomeSummary } from './lro/stepHelpers';
import { taskRegistry } from './TaskRegistry';
import { NoteTask } from '@openliri/tasks/NoteTask';
import { TaskStatus } from './types';
import { OrchestrationEventType as OrchEvent } from '@modules/agent';
import type { PlanProgressData } from '@modules/agent';
import { handleError } from '@openliri/infra/error';
import {
  auditPlanCreated,
  auditPlanStatusChange,
} from './plan/planStatusAudit';
import {
  safePublish,
  PLAN_STATUS_RUNNING,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
  STEP_STATUS_CANCELLED,
} from './taskOrchestratorSupport';
import type { PlanStep, Plan } from './taskOrchestratorSupport';
import { TaskOrchestratorPlanBase } from './taskOrchestratorPlanBase';

export {
  STEP_STATUS_PENDING,
  PLAN_STATUS_FAILED,
  PLAN_STATUS_RUNNING,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
  STEP_STATUS_CANCELLED,
  STEP_STATUS_RUNNING,
  PLAN_ACCEPTANCE_PENDING,
  PLAN_ACCEPTANCE_ACCEPTED,
  PLAN_ACCEPTANCE_REJECTED,
} from './taskOrchestratorSupport';
export type { PlanStep, Plan, PlanProgress } from './taskOrchestratorSupport';

export class TaskOrchestrator extends TaskOrchestratorPlanBase {
  markStepCompleted(
    stepId: string,
    result?: string,
    meta?: {
      terminationReason?: string;
      toolOutcomes?: ToolOutcomeSummary;
      /** LRO-12：本步真实产物路径台账（空数组 = 跑了但没产物，**不推进进度**） */
      artifacts?: string[];
      /** 2026-12-05：本步交付物是文本（TAOR 正常收尾 + 零工具调用 + 非空最终答复） */
      textDeliverable?: boolean;
      /**
       * 2026-12-11：本步完成时**没有结论标记**（`step_unverified`）。
       * 仍记 `completed`（向后兼容），但进度/播报不得据此宣布"执行完成"。
       */
      unverified?: boolean;
    }
  ): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;

    step.status = 'completed';
    step.result = result;
    // E1①（2026-09-05，方案甲）：终止原因透传落 PlanStep（供上层 retry/扩容决策）
    step.terminationReason = meta?.terminationReason;
    // 2026-12-11：未证实达成标记（本次完成口径为准；重跑后带标记即清掉旧的未证实）
    step.unverified = meta?.unverified === true ? true : undefined;
    // PR-5：结构化工具结局（审查门据此判"失败/拦截/待审批"）
    if (meta?.toolOutcomes) step.toolOutcomes = meta.toolOutcomes;
    // LRO-12（2026-10-26）：产物台账（**空数组也要落**，与"未采集"区分）
    if (meta?.artifacts) step.artifacts = [...new Set(meta.artifacts)];
    // 2026-12-05：文本交付证据（重试时保留前一次尝试的文本证据，与 artifacts 合并口径一致）
    if (meta?.textDeliverable === true || step.textDeliverable === true) {
      step.textDeliverable = true;
    }

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.COMPLETED);
    }

    // 2026-11-02（根因修复）：终态**如实化** —— "步骤都到达终态" ≠ "目标达成"
    // 2026-12-06：执行循环内暂缓结算 —— 轮尾 review 可能 retry 重开步骤，结算必须等 review 之后。
    const allDone = this.settlementDeferred.has(plan.id)
      ? false
      : this._settlePlanFinalStatus(plan);

    this.savePlan(plan);

    safePublish(OrchEvent.PLAN_STEP_COMPLETED, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      result,
    });

    this.emitPlanProgress(plan);
    if (allDone) {
      this.emitPlanCompleted(plan);
    }

    return step;
  }

  /**
   * 标记步骤为失败，同步更新 TaskRegistry 中对应任务状态
   */
  markStepFailed(
    stepId: string,
    error?: string,
    meta?: {
      partialOutput?: string;
      /** E1① 同源：终止原因（max_turns/timeout/budget_exhausted 等，供 resume 扩容判定） */
      terminationReason?: string;
      /** PR-5：结构化工具结局（失败步骤同样落库，供审查门/审计区分原因） */
      toolOutcomes?: ToolOutcomeSummary;
    }
  ): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;

    // BUG-3 修复（2026-08-23）：幂等——已终态步骤不重复覆盖（防止中止后
    // runCollect 抛错把 cancelled 误标为 failed）
    if (
      step.status === 'completed' ||
      step.status === 'failed' ||
      step.status === 'cancelled'
    ) {
      return step;
    }

    step.status = 'failed';
    step.error = error;
    // P1-3（2026-09-06）：失败路线保留——终败前产出片段随失败落 plan step，不丢失
    if (meta?.partialOutput) step.partialOutput = meta.partialOutput;
    // U-02（2026-10-19）：非收敛失败同样保留终止原因（resume 扩容续跑据此选候选步骤）
    step.terminationReason = meta?.terminationReason;
    // PR-5：结构化工具结局（失败步骤也落库）
    if (meta?.toolOutcomes) step.toolOutcomes = meta.toolOutcomes;

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.FAILED, error);
    }

    const allDone = this.settlementDeferred.has(plan.id)
      ? false
      : this._settlePlanFinalStatus(plan);

    this.savePlan(plan);

    safePublish(OrchEvent.PLAN_STEP_COMPLETED, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      result: error,
    });

    this.emitPlanProgress(plan);
    if (allDone) {
      this.emitPlanCompleted(plan);
    }

    return step;
  }

  /**
   * 2026-11-13（PDL 暂停态）：把计划标记为「等待用户审批」。
   *
   * 与 LRO 的 `suspendPlanForApproval` 同语义：**不**把步骤判失败、**不**终态化计划，
   * 只置 `plan.paused` 并在步骤上留一条可见原因；真实执行状态仍为 running。
   *
   * 为什么不做成新的 status/step 状态：见 `Plan.paused` 的注释（状态词汇 Register-or-Fail）。
   */
  markPlanAwaitingApproval(
    stepId: string,
    reason: string
  ): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;
    plan.paused = true;
    auditPlanStatusChange(plan, 'running', 'awaiting_approval');
    plan.status = 'running';
    step.result = reason;
    this.savePlan(plan);
    this.emitPlanProgress(plan);
    return step;
  }

  /**
   * Q3（2026-11-30，真机 `session_mx1oo7p87e3cdfc741` / 计划 `plan_mx1p0xma_d0be`）：
   * 审批卡**过期/不可回复** ⇒ 收口该会话「等待审批」的计划。
   *
   * 缺陷实证：计划步骤停在等审批（`plan.paused`），卡片 TTL 到期后只收口了会话
   * 与 PDCA 检查点，计划仍是 `running + paused` ⇒ 下次启动又被 `plan-startup` 续跑，
   * 形成「唤醒 → 再等审批 → 过期」循环（该会话 6 次唤醒 / 2 张卡过期）。
   *
   * 口径：非终态步骤落 `cancelled`（原因如实记为审批过期），计划据此落 `failed`；
   * **不**记成 `completed`（没执行 ≠ 完成，AR-3）。下次是否继续由用户显式发起。
   *
   * @returns 收口的计划数
   */
  settlePlansAwaitingApproval(
    sessionId: string,
    reason: string = 'approval_expired'
  ): number {
    this.ensureInitializedSync();
    let settled = 0;
    for (const plan of [...this.plans.values()]) {
      if (plan.sessionId !== sessionId || !plan.paused) continue;
      // 先摘暂停标记：`_settlePlanFinalStatus` 在 paused 时拒绝终态化
      plan.paused = false;
      for (const step of plan.steps) {
        if (
          step.status === STEP_STATUS_COMPLETED ||
          step.status === STEP_STATUS_FAILED ||
          step.status === STEP_STATUS_CANCELLED
        ) {
          continue;
        }
        this.markStepCancelled(step.id, reason);
      }
      // 无未终态步骤（历史数据）⇒ 直接终态化，避免计划永远停在 running
      if (plan.status === PLAN_STATUS_RUNNING) {
        if (this._settlePlanFinalStatus(plan)) {
          this.savePlan(plan);
          this.emitPlanCompleted(plan);
        }
      }
      settled += 1;
    }
    return settled;
  }

  /**
   * 标记步骤为已取消（BUG-3 修复，2026-08-23）：用户主动中止时终态化当前步骤，
   * 区别于 failed（异常中止）。幂等：已终态步骤不重复处理。
   */
  markStepCancelled(stepId: string, reason?: string): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;
    // 幂等：已终态（completed/failed/cancelled）不重复处理
    if (
      step.status === 'completed' ||
      step.status === 'failed' ||
      step.status === 'cancelled'
    ) {
      return step;
    }

    step.status = 'cancelled';
    if (reason) step.error = reason;

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.KILLED);
    }

    const allDone = this.settlementDeferred.has(plan.id)
      ? false
      : this._settlePlanFinalStatus(plan);

    this.savePlan(plan);

    safePublish(OrchEvent.PLAN_STEP_COMPLETED, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      result: reason,
    });

    this.emitPlanProgress(plan);
    if (allDone) {
      this.emitPlanCompleted(plan);
    }

    return step;
  }

  /**
   * 2026-11-02（长程任务"假成功"根因修复）：**计划终态如实化**。
   *
   * 缺陷实证：`markStep{Failed,Cancelled}` 在"所有步骤到达终态"时**一律**把 plan 置
   * `completed` —— 于是 5 步全部失败/受阻的计划也算"完成"。这与
   * `architecture-compliance.md` AR-3「检查器崩溃不得当通过」同源：
   * 把"流程走完"当成"目标达成"。
   *
   * 现口径：全部 `completed` ⇒ `completed`；否则 ⇒ `failed`
   * （用户中止已置 `aborted` 的保持不动，不覆盖）。
   *
   * @returns 所有步骤是否已到达终态（供调用方决定是否发 `PLAN_COMPLETED`）
   */
  private _settlePlanFinalStatus(plan: Plan): boolean {
    // 2026-11-13：等待审批期间**不得**终态化 —— 否则"等用户批准"会被渲染成"已结束"
    if (plan.paused) return false;
    const settled = plan.steps.every(
      (s) =>
        s.status === 'completed' ||
        s.status === 'failed' ||
        s.status === 'cancelled'
    );
    if (!settled) return false;
    if (plan.status === 'aborted') return true;
    const allAchieved = plan.steps.every((s) => s.status === 'completed');
    auditPlanStatusChange(
      plan,
      allAchieved ? 'completed' : 'failed',
      'plan_settled'
    );
    plan.status = allAchieved ? 'completed' : 'failed';
    plan.completedAt = new Date().toISOString();
    return true;
  }

  /**
   * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：进入**结算暂缓**窗口。
   *
   * LRO 执行循环在 `execute → review/decide` 期间调用；期间 `markStep*` 只记步骤
   * 状态，不结算计划、不发 `PLAN_COMPLETED`。循环在 review 完成后调用
   * {@link endPlanSettlementDeferral} 退出窗口。
   */
  beginPlanSettlementDeferral(planId: string): void {
    this.settlementDeferred.add(planId);
  }

  /** 退出结算暂缓窗口（幂等）。 */
  endPlanSettlementDeferral(planId: string): void {
    this.settlementDeferred.delete(planId);
  }

  /** 当前计划是否处于结算暂缓窗口（测试/诊断用）。 */
  isPlanSettlementDeferred(planId: string): boolean {
    return this.settlementDeferred.has(planId);
  }

  /**
   * **唯一允许**的计划回退入口：`completed | failed → running`。
   *
   * 适用场景：
   *  - 轮尾 review 判 retry，需要把已结算的计划重新打开；
   *  - 执行循环在已结算计划上继续执行（`lro_reopen_for_execute`）。
   *
   * 语义：显式记录状态迁移原因、清空 `completedAt`（避免 `running` 与旧完成时间并存），
   * 并落盘 + 发进度事件。`aborted` 计划不可重开（返回 false）。
   */
  reopenPlan(planId: string, reason: string): boolean {
    const plan = this.getPlan(planId);
    if (!plan) return false;
    if (plan.status !== 'completed' && plan.status !== 'failed') return false;
    auditPlanStatusChange(plan, 'running', reason);
    plan.status = 'running';
    delete plan.completedAt;
    this.savePlan(plan);
    this.emitPlanProgress(plan);
    return true;
  }

  /**
   * 执行入口：把计划置 `running`（2026-12-06）。
   *
   * `completed/failed → running` 只能走 {@link reopenPlan} 显式重开（清 `completedAt`
   * + 留审计原因）；`aborted` 计划 fail-fast，避免中止后又被执行。
   */
  preparePlanForExecution(planId: string): Plan {
    const plan = this.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    if (plan.status === 'aborted') {
      throw new Error('Plan is aborted; refusing to execute steps');
    }
    if (!this.reopenPlan(planId, 'lro_reopen_for_execute')) {
      auditPlanStatusChange(plan, 'running', 'lro_execute_all_steps');
      plan.status = 'running';
    }
    return plan;
  }

  /**
   * 计划终态已由执行循环裁决后，**补发终态事件**（不改变 status / completedAt）。
   *
   * 与 `markStep*` 内联结算的差别：本方法只负责 UI / 历史通道的 `PLAN_COMPLETED`，
   * 状态由 LRO 的终态裁决（含目标门、准入拒绝、超轮次等）决定，避免"先 completed
   * 再 failed"或"先 completed 再 running"。
   */
  emitPlanSettled(planId: string): void {
    const plan = this.getPlan(planId);
    if (!plan) return;
    if (plan.status !== 'completed' && plan.status !== 'failed') return;
    this.emitPlanProgress(plan);
    this.emitPlanCompleted(plan);
  }

  /**
   * 中止**单个**计划（2026-11-08，真机 `plan_mw7m5cxi_7fc7`）。
   *
   * 语义：用户主动终止 ≠ 失败 ⇒ 活跃步骤落 `cancelled`、计划落 `aborted`
   * （此前 HTTP `POST /v1/plans/:id/abort` 走 `markStepFailed` ⇒ 计划被记成 `failed`
   * 且错误文案「已终止」，与审计/UI 的"已终止"状态自相矛盾）。
   *
   * @returns `false` = 计划不存在（HTTP 侧据此回 404）
   */
  async abortPlan(planId: string): Promise<boolean> {
    const plan = this.getPlan(planId);
    if (!plan) return false;

    for (const step of plan.steps) {
      if (step.status !== 'running' && step.status !== 'pending') continue;
      step.status = 'cancelled';

      const task = taskRegistry.getTask(step.taskId);
      if (task && task instanceof NoteTask) {
        task.setStatusDirect(TaskStatus.KILLED);
      } else if (task) {
        await task.kill().catch((e) => {
          void handleError(e, {
            module: 'tasks:TaskOrchestrator',
            action: 'abort_killTask',
            context: { stepId: step.id, taskId: step.taskId },
          });
        });
      }
    }

    auditPlanStatusChange(plan, 'aborted', 'user_abort');
    plan.status = 'aborted';
    plan.completedAt = new Date().toISOString();
    this.savePlan(plan);

    // 发射计划完成事件（中断）
    this.emitPlanCompleted(plan);
    return true;
  }

  /**
   * 终止所有活跃计划中的运行中或待处理任务（逐计划复用 `abortPlan`，语义唯一）
   */
  async abortAll(): Promise<void> {
    for (const plan of this.plans.values()) {
      if (plan.status !== 'running' && plan.status !== 'pending') continue;
      await this.abortPlan(plan.id);
    }
  }

  /**
   * 发射计划进度事件（节流：同一 plan ≥ 200ms 间隔，防止事件风暴）
   */
  private emitPlanProgress(plan: Plan): void {
    const now = Date.now();
    const last = this.lastProgressEmit.get(plan.id) ?? 0;
    if (now - last < 200) return; // 节流

    const progress = this.getPlanProgress(plan.id);
    if (!progress) return;

    this.lastProgressEmit.set(plan.id, now);
    const payload: PlanProgressData = {
      planId: plan.id,
      completedSteps: progress.completed,
      totalSteps: progress.total,
      percentage: progress.percent,
    };
    safePublish(
      OrchEvent.PLAN_PROGRESS,
      payload as unknown as Record<string, unknown>
    );
  }

  /**
   * 发射计划完成事件
   */
  private emitPlanCompleted(plan: Plan): void {
    safePublish(OrchEvent.PLAN_COMPLETED, {
      planId: plan.id,
      totalSteps: plan.steps.length,
      completedSteps: plan.steps.filter((s) => s.status === 'completed').length,
      failedSteps: plan.steps.filter((s) => s.status === 'failed').length,
      status: plan.status,
    });
  }

  /**
   * 保存所有计划到磁盘
   */
  async shutdown(): Promise<void> {
    for (const plan of this.plans.values()) {
      this.savePlan(plan);
    }
  }
}

export const taskOrchestrator = new TaskOrchestrator();
