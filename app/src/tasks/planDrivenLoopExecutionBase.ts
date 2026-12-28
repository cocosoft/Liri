/**
 * PlanDrivenLoop 分解执行基类（P3-3 #1824/#1828 自 PlanDrivenLoop.ts 抽出）
 */
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { TAORLoop } from '@modules/query/TAORLoop.js';
import {
  TaskDecomposer,
  MAX_SUBTASKS,
} from '@modules/ai/router/TaskDecomposer.js';
import type { DecompositionResult } from '@modules/ai/router/TaskDecomposer.js';
import {
  taskOrchestrator,
  STEP_STATUS_CANCELLED,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
  STEP_STATUS_PENDING,
} from './TaskOrchestrator.js';
import {
  isNonConvergedTermination,
  selectRerollCandidates,
} from './lro/pureDecisions.js';
import {
  buildPlanLoopResult,
  type BlockedStepInfo,
  type PlanDrivenLoopResult,
  type StepResult,
  type StepState,
} from './lro/planLoopResult.js';
import { yieldBatchToUserTurn } from './lro/executeRoundGuards.js';
import { emitPdcaLiveEvent } from './PdcaLiveEvents.js';
import { writePdcaCheckpoint } from './PdcaWorkItemBridge.js';
import type { Plan, PlanProgress } from './TaskOrchestrator.js';
import {
  scheduleTopoBatches,
  computeTopoSkips,
  type TopoTaskStatus,
} from './topoBatches.js';
import { seedDepStatusFromExistingPlan } from './planDrivenDecomposed.js';
import {
  MAX_CONSECUTIVE_BLOCKED_STEPS,
  REROLL_MAX_STEPS_PER_RUN,
  pdlRunTokenCap,
} from './planDrivenLoopSupport';
import { PlanDrivenLoopBase } from './planDrivenLoopBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:planDrivenLoop');

export abstract class PlanDrivenLoopExecutionBase extends PlanDrivenLoopBase {
  protected async _executeDecomposed(
    userMessage: string,
    decomposition: DecompositionResult,
    /** D3 二期：采纳的既有计划（设置 ⇒ 不新建计划，已结束步骤跳过） */
    existingPlan?: Plan
  ): Promise<PlanDrivenLoopResult> {
    // S0 冻结（2026-08-13）：上限以 TaskDecomposer.MAX_SUBTASKS 为唯一事实来源
    const subtasks = decomposition.subTasks.slice(0, MAX_SUBTASKS);

    // 创建 Plan 并持久化（workspaceId 从会话解析，用于项目编排面板隔离）
    const workspaceId = await taskOrchestrator.resolveWorkspaceId(
      this.sessionId
    );
    // P0-1（2026-09-06）：dependsOn 序号映射落库——TaskDecomposer 依赖为 subtask id，
    // createPlan 接受 0-based 步骤序号（仅前置 idx<i 会写入 PlanStep.dependsOn，越界自愈）
    const idxById = new Map(subtasks.map((t, idx) => [t.id, idx] as const));
    const dependsOnIdx = subtasks.map((t) =>
      (t.dependsOn ?? [])
        .map((depId) => idxById.get(depId))
        .filter((idx): idx is number => typeof idx === 'number')
    );
    // P3-2（复杂度清理）：计划创建 / 验收标准前置校验外移（**逐字搬迁**）
    this._preparePlanForSubtasks({
      userMessage,
      subtasks,
      workspaceId,
      dependsOnIdx,
      existingPlan,
    });

    // B5（架构归一 Step4）：Plan 阶段在持久层可见——createPlan 完成后回写 phase:'plan'。
    // 此前快速路径启动即在 PdcaLauncher 写 'execute'，真正 createPlan 时刻被抹掉，
    // checkpoint 从不出现 'plan'（两套体系一套在另一套影子下）。执行前再切回 'execute'。
    await this._writeDecomposedPhaseCheckpoint('plan');

    logger.info('PlanDrivenLoop 开始执行', {
      sessionId: this.sessionId,
      // 计划已由上一步创建/采纳 ⇒ 此处必然非空（拆分方法后 TS 不再跨方法收窄）
      planId: this.plan!.id,
      stepCount: subtasks.length,
      // P0-1 遥测（2026-09-06）：有依赖的步骤数——验证 dependsOn 落库与拓扑可达性
      depStepCount: dependsOnIdx.filter((d) => d.length > 0).length,
    });

    // Teamwork P2b（2026-09-06）：同类历史 pitfall 检索（注入首步 prompt；无则空）
    this._loadPitfallContext(userMessage);

    // P2（08-09）：广播 TaskCard 初始数据到前端
    this._broadcastTaskCard(subtasks);

    // 逐步骤执行（P0-1 2026-09-06：按依赖拓扑批次——依赖者永远晚于其前驱；
    // P0-1 真并行 2026-09-06：同批无依赖步骤在注入每步独立 TAOR 实例工厂后并行，
    // 未注入工厂回退逐步骤串行（现状零回归，仿 LRTO D2））
    // PR8（#9）：run 级 token 总账（0 = 不启用；并行下护栏精度为批次粒度——
    // 批次启动前检查，批内并行步骤不再逐个中断）
    const runTokenCap = pdlRunTokenCap();
    let budgetExhausted = false;
    const topoTaskShapes = subtasks.map((t) => ({
      id: t.id,
      dependsOn: t.dependsOn,
      dependsOnMode: t.dependsOnMode,
    }));
    const topoBatches = scheduleTopoBatches(topoTaskShapes);
    // O4（2026-10-09，触发条件补全方案 §三-O4）：**分治批宽分布**观测（debug，零行为变更）。
    // 用途：使 `parallel_distributed` 的触发条件「批宽 ≥ N 且现有 PDCA/OrchEngine 不覆盖」可读
    //（见 `.trae/specs/default-off-switches-review-gates.md`）。
    logger.debug('pdl:topo_batches', {
      batchCount: topoBatches.length,
      widths: topoBatches.map((b) => b.length),
      maxWidth: topoBatches.reduce((m, b) => Math.max(m, b.length), 0),
      taskCount: topoTaskShapes.length,
    });
    // 13-P1-1（2026-10-05）：依赖状态簿 —— 前批产出写入。
    // ✅ Step 2（2026-10-06，§20.6）：`computeTopoSkips` 的**有效默认已翻转为 `hard`**
    //    ⇒ 未声明 `dependsOnMode` 的步骤在前驱失败/被阻断时**会**被阻断（fail-closed）；
    //    逃生门 = 模型在分解结果里按步显式声明 `'soft'`（此时走 Step 1 的显式降级标注）。
    const depStatusById = new Map<string, TopoTaskStatus>();
    // P0-1：每步真实产出捕获（stepId → 末条 assistant 文本），供前驱注入/审计/重试引用
    const stepOutputs = new Map<string, string>();
    // D3 二期：采纳计划时，**已结束步骤**只回填前驱状态/产出（不执行）——
    // completed ⇒ ok；failed/cancelled ⇒ skipped（与原硬依赖阻断语义一致）
    seedDepStatusFromExistingPlan(existingPlan, depStatusById, stepOutputs);
    // 13-P1-1 Step 2（2026-10-06，§20.6）：被阻断步骤明细 —— 回灌为模型可见内容（见 `_buildResult`）
    const blockedSteps: BlockedStepInfo[] = [];
    // 2026-11-02（长程任务空转熔断）：连续自述受阻的步数达到阈值 ⇒ 提前终止剩余步骤。
    // 依据（会话导出实证）：编排被一个无目标消息（"请继续"）触发后，5 步全部是"需要补充
    // 信息"的澄清步骤，每步都完整跑一次模型循环，最后还播报"执行完成"。
    let cascadeAborted = false;

    // B5（架构归一 Step4）：计划已创建，进入执行前切回 phase:'execute'。
    await this._writeDecomposedPhaseCheckpoint('execute');
    for (const batch of topoBatches) {
      if (this.aborted) break;
      // P0-A 残留（2026-12-07）：同会话有用户回合在飞 ⇒ 让位（回合结束后自动继续）
      if (await yieldBatchToUserTurn(() => this.aborted, this.sessionId)) break;
      // 2026-11-13：有步骤在等用户审批 ⇒ 不再开新批次（与 LRO 的 batch 短路同口径）
      if (this.pausedForApproval) break;
      // 2026-11-02：连续自述受阻达阈值 ⇒ 不再开新批次（熔断；剩余步下面统一置 cancelled）
      if (this._consecutiveBlockedSteps >= MAX_CONSECUTIVE_BLOCKED_STEPS) {
        cascadeAborted = true;
        break;
      }
      // PR8（#9）：累计 token 达 run 级上限 → 不再执行后续批次（预算告警）
      if (runTokenCap > 0 && this.totalTokens >= runTokenCap) {
        budgetExhausted = true;
        break;
      }

      // batch 内拓扑任务 → subtasks 原序映射（保持计划顺序语义，供日志/进度/前驱注入用）
      // 13-P1-1：先按已产出前驱状态算阻断（soft 缺省 ⇒ 恒空）
      const depSkips = computeTopoSkips(topoTaskShapes, depStatusById);
      const runnable: Array<{
        task: DecompositionResult['subTasks'][number];
        i: number;
        stepId: string;
      }> = [];
      for (const topoTask of batch) {
        const i = subtasks.findIndex((t) => t.id === topoTask.id);
        if (i < 0) continue;
        const stepId = this.plan?.steps[i]?.id || subtasks[i].id;
        // D3 二期：采纳既有计划时，**已结束步骤不执行**（completed/skipped 已在批次前回填）
        if (
          subtasks[i].status === STEP_STATUS_COMPLETED ||
          subtasks[i].status === 'skipped'
        ) {
          continue;
        }
        const skipReason = depSkips.get(topoTask.id);
        if (skipReason) {
          // 13-P1-1：硬依赖失败 ⇒ 本步**不执行**，如实标注（plan 步标 cancelled + 明确原因）
          depStatusById.set(topoTask.id, 'skipped');
          subtasks[i].status = 'skipped';
          subtasks[i].result = `[DEPENDENCY_BLOCKED] ${skipReason}`;
          // Step 2（2026-10-06）：登记明细 ⇒ 随 result 回灌为**模型可见**内容（原只落 plan/SSE）
          blockedSteps.push({
            stepId,
            description: subtasks[i].description,
            reason: skipReason,
          });
          taskOrchestrator.markStepCancelled(
            stepId,
            `[DEPENDENCY_BLOCKED] ${skipReason}`
          );
          this._broadcastStepProgress(stepId, 'cancelled', i, subtasks.length);
          logger.warn('步骤因硬依赖失败被阻断（13-P1-1）', {
            sessionId: this.sessionId,
            planId: this.plan?.id,
            stepId,
            reason: skipReason,
          });
          continue;
        }
        runnable.push({
          task: subtasks[i],
          i,
          stepId,
        });
      }
      if (runnable.length === 0) continue;

      // 并行前提：每步独立 TAORLoop 实例（工厂注入），杜绝共享实例状态串扰
      const canParallel = runnable.length > 1 && !!this.taorLoopFactory;
      if (canParallel) {
        logger.info('无依赖步骤批次并行执行', {
          sessionId: this.sessionId,
          planId: this.plan?.id,
          batchSize: runnable.length,
          stepIds: runnable.map((r) => r.stepId),
        });
        const settled = await Promise.allSettled(
          runnable.map((r) =>
            this._executeOneStep(
              r.task,
              subtasks,
              r.i,
              r.stepId,
              idxById,
              stepOutputs,
              depStatusById
            )
          )
        );
        // 13-P1-1：记录本批状态（供后续批次 hard 依赖阻断判定）
        settled.forEach((s, k) => {
          depStatusById.set(
            runnable[k].task.id,
            s.status === 'fulfilled' ? s.value : 'failed'
          );
        });
      } else {
        for (const r of runnable) {
          if (this.aborted) break;
          // 2026-11-02：串行批次内同样熔断（同一批常包含多个"澄清型"步骤）
          if (this._consecutiveBlockedSteps >= MAX_CONSECUTIVE_BLOCKED_STEPS) {
            cascadeAborted = true;
            break;
          }
          const st = await this._executeOneStep(
            r.task,
            subtasks,
            r.i,
            r.stepId,
            idxById,
            stepOutputs,
            depStatusById
          );
          depStatusById.set(r.task.id, st);
          // 2026-11-13：串行批次内出现"等待审批" ⇒ 不再继续本批剩余步骤
          if (this.pausedForApproval) break;
        }
      }
    }

    if (cascadeAborted) {
      // 2026-11-02：剩余步骤**不执行**（不是"完成"，也不是"尝试后失败"）⇒ 置 cancelled 并写明原因。
      // 这样收尾汇报能如实区分：达成 N 步 / 受阻 M 步 / 因空转熔断未执行 K 步。
      if (this.plan) {
        const stepTotal = this.plan.steps.length;
        this.plan.steps.forEach((s, idx) => {
          if (s.status === 'pending' || s.status === 'running') {
            taskOrchestrator.markStepCancelled(
              s.id,
              `[STEP_CASCADE_BLOCKED] 连续 ${MAX_CONSECUTIVE_BLOCKED_STEPS} 步自述受阻，提前终止剩余步骤`
            );
            this._broadcastStepProgress(s.id, 'cancelled', idx, stepTotal);
          }
        });
      }
      logger.warn('连续步骤自述受阻 ⇒ 熔断剩余步骤', {
        sessionId: this.sessionId,
        planId: this.plan?.id,
        threshold: MAX_CONSECUTIVE_BLOCKED_STEPS,
      });
    }

    if (budgetExhausted) {
      this.budgetExhausted = true;
      // PR8（#9）：预算耗尽收尾——剩余步骤置 cancelled、plan failed（run 级总账兜底）
      const exhaustedPlan = this.plan;
      if (exhaustedPlan) {
        for (const s of exhaustedPlan.steps) {
          if (s.status === 'pending' || s.status === 'running') {
            s.status = 'cancelled';
            if (!s.error) s.error = 'PDCA run 级 token 预算耗尽';
          }
        }
        exhaustedPlan.status = 'failed';
        (
          taskOrchestrator as unknown as {
            savePlan(p: unknown): void;
          }
        ).savePlan(exhaustedPlan);
      }
      logger.warn('[pdl] run 级 token 预算耗尽（budget_alarm）', {
        sessionId: this.sessionId,
        planId: this.plan?.id,
        totalTokens: this.totalTokens,
        cap: runTokenCap,
      });
    }

    // P2-5（2026-11-28，台账 L15584）：**非收敛失败步骤的计划级一次性重跑** ——
    // 步骤内重试对 `aborted` 明确不重试（避免同一守卫立刻再中止），但"上游步骤随后修好了
    // 缺陷"这个前提只有计划级看得见（真机 `pdca_mw8lrnmb`：step_5 修好 game.js 后 step_9 永久失败）。
    await this._rerollNonConvergedSteps({
      subtasks,
      idxById,
      stepOutputs,
      depStatusById,
      budgetExhausted,
      cascadeAborted,
    });

    // P2（08-09）：广播计划完成
    if (this.plan) {
      const progress = taskOrchestrator.getPlanProgress(this.plan.id);
      this._emitSSE('plan:completed', {
        planId: this.plan.id,
        sessionId: this.sessionId,
        // 2026-11-13：暂停态 ⇒ 前端渲染"等待审批"而不是"已结束"
        paused: this.pausedForApproval,
        progress: progress
          ? {
              total: progress.total,
              completed: progress.completed,
              failed: progress.failed,
              percent: progress.percent,
            }
          : null,
      });
    }

    // OBS（M1a）：分解链完成 → complete（独立通道；会话摘要落盘由 M2 负责）
    const completedSteps = this.stepResults.filter(
      (r) => r.state === 'completed'
    ).length;
    const failedSteps = this.stepResults.filter(
      (r) => r.state === 'failed'
    ).length;
    void emitPdcaLiveEvent(
      'pdca:stage:complete',
      {
        sessionId: this.sessionId,
        taskId: this.taskId,
        projectId: this.projectId,
        planId: this.plan?.id,
      },
      {
        stage: 'execute',
        status: this.aborted ? 'cancelled' : 'completed',
        completedSteps,
        totalSteps: subtasks.length,
        failedSteps,
        tokenCost: this.totalTokens,
        durationMs: Date.now() - this.startTime,
        message:
          failedSteps > 0
            ? `完成但 ${failedSteps} 步失败`
            : this.aborted
              ? '已中止'
              : '全部步骤完成',
      }
    );

    return this._buildResult(
      true,
      this.stepResults,
      subtasks.length,
      blockedSteps
    );
  }

  /**
   * P2-5（2026-11-28，台账 L15584）：**非收敛失败步骤的计划级一次性重跑**。
   *
   * 只做三件事：① 用纯函数挑候选（`selectRerollCandidates`）；② 复位该步的失败事实；
   * ③ 按既有 `_executeOneStep` 再跑一次（不新建重试框架）。每步每 run 至多一次，
   * 且 `halted`（中止 / 预算耗尽 / 空转熔断 / 等待审批）时整体跳过。
   */
  protected async _rerollNonConvergedSteps(params: {
    subtasks: DecompositionResult['subTasks'];
    idxById: Map<string, number>;
    stepOutputs: Map<string, string>;
    depStatusById: Map<string, TopoTaskStatus>;
    /** 本轮是否已因预算耗尽提前收尾（由调用方传入，避免把判定堆进 `_executeDecomposed` 的复杂度） */
    budgetExhausted: boolean;
    /** 本轮是否已因连续受阻熔断剩余步骤 */
    cascadeAborted: boolean;
  }): Promise<void> {
    const plan = this.plan;
    if (!plan) return;
    const candidates = selectRerollCandidates({
      steps: plan.steps.map((s) => ({
        id: s.id,
        status: s.status,
        terminationReason: s.terminationReason,
        dependsOn: s.dependsOn,
      })),
      alreadyRerolled: this.rerolledStepIds,
      halted:
        this.aborted ||
        this.pausedForApproval ||
        params.budgetExhausted ||
        params.cascadeAborted,
      limit: REROLL_MAX_STEPS_PER_RUN,
    });
    if (candidates.length === 0) return;
    logger.info('非收敛失败步骤进入计划级重跑', {
      sessionId: this.sessionId,
      planId: plan.id,
      stepIds: candidates,
      limit: REROLL_MAX_STEPS_PER_RUN,
    });
    for (const stepId of candidates) {
      if (this.aborted || this.pausedForApproval) break;
      const i = plan.steps.findIndex((s) => s.id === stepId);
      const step = i >= 0 ? plan.steps[i] : undefined;
      const task = i >= 0 ? params.subtasks[i] : undefined;
      if (!step || !task) continue;
      this.rerolledStepIds.add(stepId);
      // 复位失败事实（error / result / terminationReason）：不清掉的话，
      // `markStepFailed` 的"已终态即跳过"守卫与审查门会把旧失败继续当本轮结论
      step.status = STEP_STATUS_PENDING;
      step.error = undefined;
      step.result = undefined;
      step.terminationReason = undefined;
      // 同一 stepId 只保留最新一次结果（否则已完成的步仍被旧的 failed 记录计数）
      this.stepResults = this.stepResults.filter((r) => r.stepId !== stepId);
      const status = await this._executeOneStep(
        task,
        params.subtasks,
        i,
        stepId,
        params.idxById,
        params.stepOutputs,
        params.depStatusById
      );
      params.depStatusById.set(task.id, status);
      logger.info('计划级重跑结束', {
        sessionId: this.sessionId,
        planId: plan.id,
        stepId,
        status,
      });
    }
  }

  /**
   * P3-2（复杂度清理）：创建/采纳计划 + demand 验收标准前置校验（从 `_executeDecomposed`
   * **逐字外移**）：既有计划直接采纳；否则先校验 demand 每步都有可判定验收标准，再建计划。
   */
  protected _preparePlanForSubtasks(params: {
    userMessage: string;
    subtasks: DecompositionResult['subTasks'];
    workspaceId: string | undefined;
    dependsOnIdx: number[][];
    existingPlan?: Plan;
  }): void {
    const { userMessage, subtasks, workspaceId, dependsOnIdx, existingPlan } =
      params;

    if (existingPlan) {
      // D3 二期：采纳既有计划 —— 不新建、不改写步骤（状态由执行路径逐步推进）；
      // demand 的"验收标准前置"在计划创建时已校验过，此处不重复拦截。
      this.plan = existingPlan;
      return;
    }

    // P0-1（2026-11-10，demand 准入门）：**验收标准前置**由分解结果承接。
    // 许愿式会话没有人在环上兜底 ⇒ 某步缺失可判定验收标准就不允许开工（与阶段链
    // 子 PDCA 的 `PLAN_CRITERIA_MISSING` 同口径）；非 demand 会话保持原行为（undefined）。
    const acceptance = this.demand
      ? subtasks.map((t) => (t.acceptanceCriteria ?? '').trim())
      : undefined;
    if (acceptance) {
      const missing = acceptance
        .map((c, index) => (c ? -1 : index))
        .filter((index) => index >= 0);
      if (missing.length > 0) {
        throw new AppError(
          'demand 计划缺少可判定的验收标准',
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          'PLAN_CRITERIA_MISSING',
          { missingSteps: missing.map((index) => index + 1) }
        );
      }
    }

    this.plan = taskOrchestrator.createPlan(
      userMessage.slice(0, 200),
      subtasks.map((t) => t.description),
      this.sessionId,
      undefined,
      acceptance,
      workspaceId,
      dependsOnIdx,
      // P0-1（2026-12-08）：分解阶段声明的产物 → 执行期完成门校验
      subtasks.map((t) => t.expectedArtifacts ?? [])
    );
  }

  /**
   * P3-2：分解路径的 PDCA 相位回写（`plan` → `execute`）。
   *
   * P0-1（2026-11-10）：demand 走 PDL 后，检查点必须自带自主度身份 ——
   * 否则 `stats:demand`（指标 4）会把许愿式任务算成 interactive。
   */
  protected async _writeDecomposedPhaseCheckpoint(
    phase: 'plan' | 'execute'
  ): Promise<void> {
    if (!this.taskId) return;
    await writePdcaCheckpoint(this.taskId, {
      taskId: this.taskId,
      phase,
      status: 'running',
      sessionId: this.sessionId,
      projectId: this.projectId,
      ...(this.demand ? { demand: true } : {}),
    });
  }

  /** P3-2：同类历史 pitfall 检索并注入首步 prompt（从 `_executeDecomposed` 逐字外移） */
  protected _loadPitfallContext(userMessage: string): void {
    this._pitfallContext = this.pitfallRetriever
      ? this.pitfallRetriever({ description: userMessage })
      : '';
    if (this._pitfallContext) {
      logger.info('pitfall 检索注入首步', {
        sessionId: this.sessionId,
        // 本方法只在计划创建/采纳之后调用 ⇒ `plan` 必然非空
        planId: this.plan!.id,
        contextLength: this._pitfallContext.length,
      });
    }
  }

  /**
   * P0-1 真并行（2026-09-06）：执行单个子任务步骤（含 P0-2 失败门控重试）。
   * 由 _executeDecomposed 按拓扑批次调用——批次内可并行（注入 taorLoopFactory 时每步
   * 独立 TAOR 实例，杜绝共享实例状态串扰）或逐步骤串行（复用 this.taorLoop，现状零回归）。
   * 产出写入 stepOutputs（供依赖者前驱注入/审计）；终态落盘与广播逻辑与串行版一致。
   * 13-P1-1 Step 1：另读 `depStatusById`（前批已执行前驱状态）以标注依赖降级。
   */
}
