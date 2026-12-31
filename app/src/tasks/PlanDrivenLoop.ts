/**
 * PlanDrivenLoop — 计划驱动的 TAOR 循环编排器
 *
 * 在 TAORLoop 之上加轻量计划层，实现复杂任务的自动分解与进度跟踪。
 * RC-E 落地（2026-08-09），基于 2026-06-04~29 设计迭代。
 *
 * 两阶段：
 *   PLAN → 复杂度判定门 + TaskDecomposer 分解
 *   EXECUTE → 逐步骤 TAORLoop.run(step) → TaskOrchestrator 同步状态
 *
 * 专家优化（已采纳）：
 *   1. 复杂度判定门：简单任务跳过分解，直接执行（S0 起结构化判定，CS02）
 *   2. 子任务上限 5 个（TaskDecomposer.MAX_SUBTASKS 唯一来源，S0 冻结）
 *   3. 子任务不放 messages，仅简短注入 step prompt
 *   4. 分解失败降级为单步执行（不阻塞主流程）
 */
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { TAORLoop } from '@modules/query/TAORLoop.js';
import type { DecompositionResult } from '@modules/ai/router/TaskDecomposer.js';
import {
  taskOrchestrator,
  STEP_STATUS_CANCELLED,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
  STEP_STATUS_PENDING,
} from './TaskOrchestrator.js';
import {
  buildResumeDecomposition,
  isPlanResumableByExecutor,
} from './plan/planResumeExecution';
import {
  resolveStepVerdict,
  STEP_VERDICT_BLOCKED,
  STEP_VERDICT_PARTIAL,
  STEP_VERDICT_UNVERIFIED,
} from './stepVerdict.js';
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
import { emitPdcaLiveEvent } from './PdcaLiveEvents.js';
import { goalMetricsService } from './db/GoalMetricsService.js';
import type { Plan, PlanProgress } from './TaskOrchestrator.js';
import {
  scheduleTopoBatches,
  computeTopoSkips,
  type TopoTaskStatus,
} from './topoBatches.js';
import {
  DEFAULT_ESCALATE_FAILURE_RATE,
  DEFAULT_ESCALATE_MIN_SAMPLES,
  getTaskOutcomeLedger,
  shouldEscalateGranularity,
  TaskOutcomeLedger,
} from './behaviorFeedback.js';
import {
  decideSimplePath,
  buildPredecessorSummary,
  buildDirectPausedStep,
  buildAndEmitDirectNonConvergedOutcome,
} from './planDrivenLoopSupport';
import { PlanDrivenLoopExecutionBase } from './planDrivenLoopExecutionBase';

const logger = getLogger('tasks:planDrivenLoop');

export type { PlanDrivenLoopResult } from './planDrivenLoopSupport';
export {
  classifyTaskComplexity,
  hasDangerousToolIntent,
  isEligibleForFastPath,
  decideSimplePath,
  buildPredecessorSummary,
} from './planDrivenLoopSupport';
export type {
  TAORLoopFactoryOptions,
  PlanDrivenLoopConfig,
  TaskComplexity,
  DependencyProbe,
} from './planDrivenLoopSupport';

export class PlanDrivenLoop extends PlanDrivenLoopExecutionBase {
  async run(userMessage: string): Promise<PlanDrivenLoopResult> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('core:planDrivenLoop', {
      'session.id': this.sessionId,
    });

    this.startTime = Date.now();
    this.stepResults = [];
    this.totalTokens = 0;
    // P2-5（2026-11-28，台账 L15584）：每次 run 重置"已重跑"账本（每 run 每步至多一次）
    this.rerolledStepIds.clear();
    this.aborted = false;
    this.budgetExhausted = false;
    // P2-2（2026-11-06）：保存完整任务源，供每步 prompt 回锚（Plan.description 只有 200 字）
    this.planSource = userMessage;
    // B2（2026-09-04）：每次 run 前 reset——TAORLoop 实例可能跨消息/跨 step 复用，
    // 不 reset 则上一轮 stopped/turnCount/守卫残留会导致本轮 reason 早退（空转/无输出）
    this.taorLoop.reset();
    // D2（2026-09-17）：每次 run 重置步骤实例唯一性护栏
    this.runStepLoops.clear();
    // OBS（M1a）：独立事件通道 stage:start
    void emitPdcaLiveEvent(
      'pdca:stage:start',
      {
        sessionId: this.sessionId,
        taskId: this.taskId,
        projectId: this.projectId,
      },
      { stage: 'plan', status: 'started' }
    );

    try {
      span?.addEvent('planDrivenLoop.entry', {
        'message.length': userMessage.length,
        enableAutoDecompose: this.enableAutoDecompose,
        hasDecomposer: !!this.decomposer,
        ...(this.resumePlanId ? { resumePlanId: this.resumePlanId } : {}),
      });

      // D3 二期（2026-11-14）：系统级续跑 —— 采纳既有计划，跳过复杂度门/分解/新建计划。
      // 计划不可续（不存在 / 全终态）⇒ 如实记日志并**回退**既有路径（不静默假装已续跑）。
      if (this.resumePlanId) {
        const adopted = await this._adoptExistingPlan(this.resumePlanId);
        if (adopted) {
          span?.addEvent('planDrivenLoop.resumePlan', {
            planId: adopted.plan.id,
            stepCount: adopted.plan.steps.length,
          });
          logger.info('按既有计划续跑（系统级）', {
            sessionId: this.sessionId,
            planId: adopted.plan.id,
            stepCount: adopted.plan.steps.length,
          });
          this.onModeDecided?.('decomposed');
          return this._recordOutcome(
            'decomposed',
            await this._executeDecomposed(
              userMessage,
              adopted.decomposition,
              adopted.plan
            )
          );
        }
        logger.warn('计划续跑跳过：计划不存在或已无未完成步骤，回退既有路径', {
          sessionId: this.sessionId,
          planId: this.resumePlanId,
        });
      }
      // 复杂度判定门：简单任务跳过分解，直接执行（T-②05：阈值取本次生效判据）
      // 13-P2-2：接**最小回流点**——简单路径近期失败率偏高 ⇒ 不走近路（升级为分解/经典路径）
      // LRO-11（2026-10-26）：长任务信号（forceDecompose）**压过**长度门。
      // P0-1 跟进（2026-11-10）：判定只看**用户原话**（`classificationSource`）—— 增强计划源
      // 里的助手正文会把"解释一下 X"这类短目标顶过长度门，导致过度分解（真机 `pdca_mw9q1h08`）。
      const classifyText = this.classificationSource?.trim() || userMessage;
      let useSimplePath = decideSimplePath({
        message: classifyText,
        policy: this.fastPathPolicy,
        forceDecompose: this.forceDecompose,
      });
      if (this.forceDecompose && !useSimplePath) {
        logger.info('长任务信号升级：跳过快速路径，强制分解', {
          sessionId: this.sessionId,
          taskId: this.taskId,
          messageLength: classifyText.trim().length,
        });
      }
      if (useSimplePath) {
        const signal = this.outcomeLedger.signal(this._ledgerKey('simple'));
        if (
          shouldEscalateGranularity(signal, {
            minSamples: this.escalateMinSamples,
            failureRate: this.escalateFailureRate,
          })
        ) {
          useSimplePath = false;
          span?.addEvent('planDrivenLoop.granularityEscalated', {
            sampleCount: signal?.sampleCount ?? 0,
            failureRate: signal?.failureRate ?? 0,
          });
          logger.info('反馈回流：简单路径近期失败率偏高，升级为分解/经典路径', {
            sessionId: this.sessionId,
            sampleCount: signal?.sampleCount,
            failureRate: signal?.failureRate,
          });
        }
      }
      if (useSimplePath) {
        span?.addEvent('planDrivenLoop.simpleTask', {
          reason: 'complexity_gate',
        });
        logger.info('简单任务，跳过分解直接执行', {
          sessionId: this.sessionId,
        });
        // LRO-11：先告知调用方本次执行模式（用户可见提示），再执行
        this.onModeDecided?.('simple');
        return this._recordOutcome(
          'simple',
          await this._executeDirect(userMessage)
        );
      }

      // 尝试分解
      let decomposed: DecompositionResult | undefined;
      if (this.enableAutoDecompose && this.decomposer) {
        try {
          span?.addEvent('planDrivenLoop.decompose.start');
          const decomposition = await this.decomposer.decompose(userMessage);
          if (decomposition.subTasks.length > 1) {
            span?.addEvent('planDrivenLoop.decompose.success', {
              subTaskCount: decomposition.subTasks.length,
            });
            logger.info('任务分解成功，逐步骤执行', {
              sessionId: this.sessionId,
              stepCount: decomposition.subTasks.length,
            });
            decomposed = decomposition;
          } else {
            span?.addEvent('planDrivenLoop.decompose.singleTask');
          }
        } catch (err) {
          // P0-1（2026-11-10）：catch **只覆盖分解本身** —— 执行期错误（尤其是 demand 的
          // `PLAN_CRITERIA_MISSING`）不得被这里吞成"降级直执行"，否则验收标准前置静默失效。
          span?.addEvent('planDrivenLoop.decompose.failed', {
            error: String(err),
          });
          logger.warn('任务分解失败，降级为直接执行', {
            error: String(err),
            sessionId: this.sessionId,
          });
        }
      }
      if (decomposed) {
        // LRO-11：先告知调用方本次执行模式（用户可见提示），再执行
        this.onModeDecided?.('decomposed');
        // A1（2026-10-01）：原此处调用 selectPattern 记录所套模式——该决策对本层无任何
        // 执行后果（PDL 只能分解/直执行，无法承接 competitive_strategy），且输入是硬编码
        // 字面量 ⇒ 必然退化为日志。决策权已归位到分流层（ChatManager._maybeLaunchPdca，
        // 见 .trae/specs/pattern-executable-assembly.md §3.3），本层不再重复选择。
        return this._recordOutcome(
          'decomposed',
          await this._executeDecomposed(userMessage, decomposed)
        );
      }

      span?.addEvent('planDrivenLoop.directExecute');
      // 降级：直接执行（13-P2-2：计入 'direct' 分桶，与快速路径 'simple' 隔离）
      // LRO-11：先告知调用方本次执行模式（用户可见提示），再执行
      this.onModeDecided?.('direct');
      return this._recordOutcome(
        'direct',
        await this._executeDirect(userMessage)
      );
    } finally {
      // S2（2026-08-13）：message 粒度成本落库 usage_records（avgTokenCostPerTask 数据源，P1-5 §4）
      void goalMetricsService
        .init()
        .then(() =>
          goalMetricsService.recordMessageUsage({
            sessionId: this.sessionId,
            totalTokens: this.totalTokens,
            durationMs: Date.now() - this.startTime,
          })
        )
        .catch((err) =>
          handleError(err, {
            module: 'core:planDrivenLoop',
            action: 'goalMetricsRecord',
            context: { sessionId: this.sessionId },
          })
        );
      try {
        otel.endSpanSafe(span);
      } catch {
        /* span 可能已结束 */
      }
    }
  }

  /** 获取当前进度 */

  private async _executeDirect(
    userMessage: string
  ): Promise<PlanDrivenLoopResult> {
    // B1（2026-09-04）：传 messages+deps 而非 prompt——prompt 路径会让 TAORLoop
    // 用空壳 deps（executeTools 返回 []）覆盖注入，导致快速路径"空转无工具"。
    const result = await this._runCollect(userMessage);
    this.totalTokens += result.totalTokens;
    // 2026-11-06（审批根因簇 P0-2）：审批暂停 **≠** 直接执行完成。
    // TAOR 现在遇到"工具已提交审批"即收尾（不再空转到 maxTurns）⇒ 若仍按 completed
    // 播报，会把"等用户批准"粉饰成"任务完成"（CS06）。批准后由 resumeStream 续跑。
    if (result.terminationReason === 'awaiting_approval') {
      // 2026-11-13：不把"等用户批准"当失败 —— 记暂停态（上游据此写暂停回执/相位）
      this.pausedForApproval = true;
      return this._buildResult(false, [
        buildDirectPausedStep({
          userMessage,
          startTime: this.startTime,
          turnCount: result.turnCount,
          totalTokens: result.totalTokens,
        }),
      ]);
    }
    // #1866：非收敛终止（circuit_breaker / max_turns / aborted / error …）不得当 1/1 步完成播报。
    if (isNonConvergedTermination(result.terminationReason)) {
      const outcome = buildAndEmitDirectNonConvergedOutcome({
        userMessage,
        startTime: this.startTime,
        terminationReason: result.terminationReason,
        turnCount: result.turnCount,
        totalTokens: result.totalTokens,
        sessionId: this.sessionId,
        taskId: this.taskId,
        projectId: this.projectId,
        planId: this.plan?.id,
      });
      return this._buildResult(false, [outcome.step]);
    }
    // OBS（M1a）：direct 完成 → phase + complete（独立通道，非会话消息）
    void emitPdcaLiveEvent(
      'pdca:stage:phase',
      {
        sessionId: this.sessionId,
        taskId: this.taskId,
        projectId: this.projectId,
        planId: this.plan?.id,
      },
      {
        stage: 'execute',
        status: 'completed',
        percent: 100,
        completedSteps: 1,
        totalSteps: 1,
        tokenCost: result.totalTokens,
        durationMs: Date.now() - this.startTime,
      }
    );
    void emitPdcaLiveEvent(
      'pdca:stage:complete',
      {
        sessionId: this.sessionId,
        taskId: this.taskId,
        projectId: this.projectId,
        planId: this.plan?.id,
      },
      { stage: 'execute', status: 'completed', message: '直接执行完成' }
    );
    return this._buildResult(false, [
      {
        stepId: 'direct',
        description: userMessage.slice(0, 100),
        state: 'completed',
        output: '直接执行完成',
        durationMs: Date.now() - this.startTime,
        turnCount: result.turnCount,
        tokenCount: result.totalTokens,
      },
    ]);
  }

  /**
   * D3 二期：取既有计划并投影为可执行分解结果（系统级续跑）。
   *
   * 口径：先复位崩溃残留的 `running` 步骤（与启动期续跑同源），再判断是否仍有未终态步骤；
   * 不可续 ⇒ `null`（调用方回退既有路径，不静默假装续跑）。
   */
  private async _adoptExistingPlan(planId: string): Promise<{
    plan: Plan;
    decomposition: DecompositionResult;
  } | null> {
    await taskOrchestrator.initialize();
    const plan = taskOrchestrator.getPlan(planId);
    if (!plan) return null;
    taskOrchestrator.resetStaleRunningSteps(planId);
    const current = taskOrchestrator.getPlan(planId) ?? plan;
    if (!isPlanResumableByExecutor(current)) return null;
    return { plan: current, decomposition: buildResumeDecomposition(current) };
  }

  /** 分解后逐步执行 */

  protected async _executeOneStep(
    task: DecompositionResult['subTasks'][number],
    subtasks: DecompositionResult['subTasks'],
    i: number,
    stepId: string,
    idxById: Map<string, number>,
    stepOutputs: Map<string, string>,
    depStatusById: ReadonlyMap<string, TopoTaskStatus>
  ): Promise<TopoTaskStatus> {
    const stepStart = Date.now();

    logger.info(`步骤 ${i + 1}/${subtasks.length}`, {
      sessionId: this.sessionId,
      stepId,
    });

    // 标记为运行中
    taskOrchestrator.markStepRunning(stepId);
    // 触发时机日志：markStepRunning 后首次进度通知（completed 通常为 0）
    logger.info('步骤 markStepRunning，触发进度通知', {
      sessionId: this.sessionId,
      stepId,
      stepIndex: i + 1,
      totalSteps: subtasks.length,
    });
    // BUG-4/S3 修复（2026-08-23）：markStepRunning 补发 in_progress 广播——
    // 前端已删除"猜状态"推进逻辑，执行中状态必须由后端广播驱动。
    this._broadcastStepProgress(stepId, 'in_progress', i, subtasks.length);
    this._notifyProgress();

    // P0-1 真并行：本步独立 TAOR 实例（工厂注入时）——abort 需中止它，故纳入活跃集。
    // D2（2026-09-17）：必须传 privateInstance:true——工厂 _getOrCreate* 按 sessionId 缓存，
    // 仅传 sessionId 会让并行批次内多步复用同一缓存实例，stepLoop.reset() 互相践踏，"真并行"失效。
    // privateInstance 亦关 enableCheckpoint，避免 step 内 checkpoint 泄漏进正常对话恢复。
    const stepLoop = this.taorLoopFactory
      ? this.taorLoopFactory(this.sessionId, { privateInstance: true })
      : this.taorLoop;
    // D2 护栏：工厂注入时本 run 内每步必须独立实例（真并行防践踏）；复用 → 断言告警
    if (this.taorLoopFactory) {
      if (this.runStepLoops.has(stepLoop)) {
        logger.error(
          'D2 违规：工厂返回已被本 run 复用的 TAOR 实例——真并行被破坏，请核对工厂是否忽略 privateInstance',
          {
            sessionId: this.sessionId,
            stepId,
          }
        );
      }
      this.runStepLoops.add(stepLoop);
    }
    this.activeStepLoops.add(stepLoop);
    try {
      // P0-1（2026-09-06）：依赖前驱产出摘要——仅注入确实已产出的前驱文本（拓扑序保证
      // 前驱先执行；无文本/无依赖则不注入，遵守 B2 每步独立上下文的防污染意图）
      // 13-P1-1 Step 1（2026-10-06，§20.6）：前驱 failed/skipped 而本步仍执行（soft 缺省）时，
      // 由 `buildPredecessorSummary` 改为**显式标注** [DEPENDENCY_DEGRADED]（CS03-002）。
      // P3-2（复杂度清理）：依赖前驱上下文组装外移为 `_buildStepDependencyContext`
      //（**逐字搬迁**，注入口径与降级标注文案不变）
      const { predecessorSummary, degradedNote } =
        this._buildStepDependencyContext({
          task,
          subtasks,
          idxById,
          stepOutputs,
          depStatusById,
          stepId,
        });

      let lastErr: unknown;
      // P0-2（2026-09-06）：失败类型门控重试——aborted 不重试；其余失败注入 objection 重跑 1 次
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // B2（2026-09-04）：每 step 独立上下文——重置 run 级状态再注入本 step prompt，
          // 避免上一步工具轨迹/stopped 状态污染下一步（PDL 步骤间本就不共享结论）
          stepLoop.reset();
          const stepPrompt = this._buildStepPrompt(
            task,
            subtasks,
            i,
            predecessorSummary,
            attempt > 0 ? String(lastErr ?? '') : undefined
          );
          // B1（2026-09-04）：同 _executeDirect——传 messages+deps 真实执行工具
          const result = await this._runCollect(stepPrompt, stepLoop);
          const duration = Date.now() - stepStart;

          // S2 修复（2026-08-23）：中止后 runCollect 返回 aborted 结果——步骤已由
          // abort() 标 cancelled，此处跳过完成标记，避免 cancelled 被覆盖为 completed。
          if (this.aborted) {
            logger.info('步骤因中止跳过完成标记（runCollect 已中止）', {
              sessionId: this.sessionId,
              stepId,
            });
            return 'skipped'; // P0-2：中止不重试，本步结束（外层批次循环随即因 aborted break）
          }

          // P0-1（2026-09-06）：步骤产出捕获——末条 assistant 文本作为本步真实结论，
          // 落 plan step.result + stepOutputs（供前驱注入/审计）；无文本时回退占位
          const stepText = stepLoop.getLastAssistantText();

          // 2026-11-02（根因修复）：**目标是否达成**由本步结论标记判定，不由"LLM 回合是否
          // 正常返回文本"判定。此前 5 步全自述"信息不足/阻塞"仍被记为 completed，
          // 最终播报"✅ 执行完成：5/5 步"（会话导出实证）。
          // 2026-11-06（审批根因簇 P0-2）：审批暂停优先于文本标记 —— TAOR 遇审批即收尾，
          // 末条 assistant 文本常为空；不得因此判成 step_done/unverified 计完成。
          const pausedForApproval =
            result.terminationReason === 'awaiting_approval';
          // 2026-11-27（真机 session_mwz477wj251057474e）：终止事实优先于模型自述
          //（io_loop / aborted 等未收敛收尾 ⇒ 即便自报 step_done 也不得计完成）
          const nonConverged = isNonConvergedTermination(
            result.terminationReason
          );
          const stepVerdict = resolveStepVerdict({
            stepText,
            pausedForApproval,
            nonConvergedReason: nonConverged
              ? result.terminationReason
              : undefined,
            turnCount: result.turnCount,
          });

          // #2764：无 [STEP_STATUS] 标记（unverified）不得直接计 completed/100%：
          // 首轮注入结论标记提醒重试一次；仍无标记则按未证实失败处理。
          if (
            stepVerdict.verdict === STEP_VERDICT_UNVERIFIED &&
            attempt === 0
          ) {
            lastErr =
              '上一步没有输出 [STEP_STATUS: step_done] 结论标记，无法证实任务已达成。' +
              '请实际执行所需操作/工具并检查产物，最后一行必须输出 [STEP_STATUS: step_done]' +
              '（若受阻或仅部分完成，请输出 STEP_BLOCKED / STEP_PARTIAL 并说明原因）。';
            logger.warn('步骤未提供结论标记，注入提醒重试一次', {
              sessionId: this.sessionId,
              stepId,
              durationMs: duration,
              outputLength: stepText.length,
              turnCount: result.turnCount,
            });
            continue;
          }

          if (
            stepVerdict.verdict === STEP_VERDICT_BLOCKED ||
            stepVerdict.verdict === STEP_VERDICT_PARTIAL ||
            stepVerdict.verdict === STEP_VERDICT_UNVERIFIED
          ) {
            // 2026-11-13（暂停态，会话 `session_mwdcivrue74d4838ff`）：工具在等用户审批
            // **不是**"本步失败" —— 不得 markStepFailed（那会让计划终态化 + 熔断后续批次），
            // 也不得递增连续受阻计数（否则用户批准两次后剩余步骤被 STEP_CASCADE_BLOCKED 取消）。
            if (pausedForApproval) {
              this.pausedForApproval = true;
              taskOrchestrator.markPlanAwaitingApproval(
                stepId,
                '⏸ 等待工具审批：批准后会自动续跑（未失败，剩余步骤未执行）'
              );
              stepOutputs.set(stepId, stepText);
              this.totalTokens += result.totalTokens;
              this.stepResults.push({
                stepId,
                description: task.description,
                state: 'failed',
                paused: true,
                output: stepText.slice(0, 2000),
                error: stepVerdict.note,
                partialOutput: stepText.slice(0, 2000) || undefined,
                durationMs: duration,
                turnCount: result.turnCount,
                tokenCount: result.totalTokens,
              });
              this._notifyProgress();
              logger.warn('步骤停在等待工具审批（不计失败、不熔断后续批次）', {
                sessionId: this.sessionId,
                planId: this.plan?.id,
                stepId,
                turnCount: result.turnCount,
              });
              return 'skipped';
            }
            // 目标未达成 ⇒ 记 failed（不计完成）。不重试：缺信息/需人决策重跑同一 prompt
            // 不会改变结论，重试只会放大空转（会话导出实证：同一空转 × 5 步）。
            const verdictNote =
              stepVerdict.verdict === STEP_VERDICT_UNVERIFIED
                ? `[STEP_UNVERIFIED] 步骤未提供 [STEP_STATUS] 结论标记，无法证实达成（已重试一次；turns=${result.turnCount}，outputLength=${stepText.length}）`
                : stepVerdict.note;
            const failureText = degradedNote
              ? `${degradedNote}\n${verdictNote}`
              : verdictNote;
            taskOrchestrator.markStepFailed(stepId, failureText, {
              partialOutput: stepText.slice(0, 2000) || undefined,
              terminationReason: result.terminationReason,
            });
            stepOutputs.set(stepId, stepText);
            this.totalTokens += result.totalTokens;
            this.stepResults.push({
              stepId,
              description: task.description,
              state: 'failed',
              output: stepText.slice(0, 2000),
              error: failureText,
              partialOutput: stepText.slice(0, 2000) || undefined,
              durationMs: duration,
              turnCount: result.turnCount,
              tokenCount: result.totalTokens,
            });
            this._broadcastStepProgress(stepId, 'failed', i, subtasks.length);
            this._notifyProgress();
            logger.warn(
              nonConverged
                ? '步骤未在预算内收敛（不计完成）'
                : '步骤目标未达成（结论标记）',
              {
                sessionId: this.sessionId,
                stepId,
                verdict: stepVerdict.verdict,
                reason: stepVerdict.reason,
                turnCount: result.turnCount,
                terminationReason: result.terminationReason,
              }
            );
            this._consecutiveBlockedSteps =
              stepVerdict.verdict === STEP_VERDICT_BLOCKED && !nonConverged
                ? this._consecutiveBlockedSteps + 1
                : 0;
            return 'failed';
          }

          // done / unverified：沿用既有 completed 口径（unverified 不臆测为达成，
          // 但也不追溯改红；收尾由 `PlanDrivenLoopResult` 如实标注条数）
          this._consecutiveBlockedSteps = 0;
          // 13-P1-1 Step 1（2026-10-06）：降级输入需**留痕**在 plan 步 result（与
          // [DEPENDENCY_BLOCKED] 对称，供用户/审计可见）；⚠️ 不并入 stepOutputs——避免降级
          // 标注污染下游注入与审计所读的"前驱正文"。
          // 2026-11-27：空正文不得兜底成「完成」（真机 step_3 空文本+aborted 被写成 result="完成"）
          const stepResultText =
            stepText.slice(0, 2000) ||
            `（本步无可见输出；终止原因：${result.terminationReason ?? 'unknown'}）`;
          taskOrchestrator.markStepCompleted(
            stepId,
            degradedNote
              ? `${degradedNote}\n${stepResultText}`
              : stepResultText,
            {
              // E1①（2026-09-05，方案甲）：步骤执行终止原因透传落 PlanStep
              terminationReason: result.terminationReason,
              // 2026-12-11：未提供结论标记 ⇒ 落 plan 步（进度/播报据此禁"执行完成"）
              ...(stepVerdict.verdict === STEP_VERDICT_UNVERIFIED
                ? { unverified: true }
                : {}),
            }
          );
          stepOutputs.set(stepId, stepText);
          this.totalTokens += result.totalTokens;

          // 轮数/token 为内部指标，仅记录日志与 StepResult 字段，不进入用户可见的 step result
          logger.info('步骤完成（含内部指标）', {
            sessionId: this.sessionId,
            stepId,
            turnCount: result.turnCount,
            tokenCount: result.totalTokens,
            durationMs: duration,
            // P0-1 遥测（2026-09-06）：步骤产出捕获长度（0=纯工具轮无文本）
            outputLength: stepText.length,
          });
          this.stepResults.push({
            stepId,
            description: task.description,
            state: 'completed',
            output: stepText || stepResultText,
            // 2026-12-11：无结论标记 ⇒ 记 completed（向后兼容）但**未证实达成**，
            // 汇总侧据此禁用"执行完成"播报（此前只写在注释里，汇总未实现）。
            ...(stepVerdict.verdict === STEP_VERDICT_UNVERIFIED
              ? { unverified: true }
              : {}),
            durationMs: duration,
            turnCount: result.turnCount,
            tokenCount: result.totalTokens,
          });

          // OBS（M1a）：步骤级 phase（独立通道）
          // LRO-12（2026-10-26）：进度取**编排器口径**（含产物门），不再按循环序号直算 ——
          // 序号直算会绕开产物门（0 产物也报 100%），且前置步失败/阻断时虚高。
          const stepProgress = this.plan
            ? taskOrchestrator.getPlanProgress(this.plan.id)
            : undefined;
          void emitPdcaLiveEvent(
            'pdca:stage:phase',
            {
              sessionId: this.sessionId,
              taskId: this.taskId,
              projectId: this.projectId,
              planId: this.plan?.id,
            },
            {
              stage: 'execute',
              status: 'completed',
              // 2026-12-11：无结论标记的"完成"要带口径 —— 计划步仍是 completed，
              // 但实时通道不得让它看起来像"已证实达成"（与汇总/回执同一口径）。
              ...(stepVerdict.verdict === STEP_VERDICT_UNVERIFIED
                ? { message: '本步未提供结论标记（未证实达成）' }
                : {}),
              stepId,
              percent:
                stepProgress?.percent ??
                Math.round(((i + 1) / subtasks.length) * 100),
              completedSteps: stepProgress?.completed ?? i + 1,
              totalSteps: stepProgress?.total ?? subtasks.length,
              currentStep: task.description.slice(0, 80),
              tokenCost: result.totalTokens,
              durationMs: duration,
            }
          );

          // P2（08-09）：SSE 推送步骤完成
          this._broadcastStepProgress(
            stepId,
            'completed',
            i,
            subtasks.length,
            duration
          );
          break; // P0-2：本步成功，退出重试循环（attempt=0 完成）
        } catch (err) {
          const duration = Date.now() - stepStart;
          // BUG-3 修复（2026-08-23）：中止触发的异常不覆盖终态——abort() 已将当前
          // 步骤置 cancelled，此处不再标 failed、不广播失败（避免前端红标"失败"）。
          if (this.aborted) {
            logger.info('步骤因中止终止（状态已 cancelled）', {
              sessionId: this.sessionId,
              stepId,
              reason: String(err),
            });
            return 'skipped'; // P0-2：中止不重试
          } else if (attempt === 0) {
            // P0-2（2026-09-06）：首败注入 objection 重试一次（API/工具异常亦仅限 1 次，
            // 有界成本由 run 级 token 预算兜底；attempt=1 的 prompt 携带本步失败原因）
            lastErr = err;
            logger.info('步骤失败，注入 objection 重试一次', {
              sessionId: this.sessionId,
              stepId,
              error: String(err).slice(0, 300),
            });
            continue;
          } else {
            // P1-3（2026-09-06）：失败路线保留——终败前从实例捕获已产出文本片段
            // （TAOR messages 保留中间 assistant 文本；纯工具轮无文本则省略），
            // 随 markStepFailed 落 plan step + stepResult，供重试/终局综合引用不丢失
            const partialOutput = stepLoop.getLastAssistantText();
            taskOrchestrator.markStepFailed(stepId, String(err), {
              partialOutput: partialOutput || undefined,
            });

            this.stepResults.push({
              stepId,
              description: task.description,
              state: 'failed',
              output: '',
              error: String(err),
              partialOutput: partialOutput || undefined,
              durationMs: duration,
              turnCount: 0,
              tokenCount: 0,
            });
            // P1-3 遥测：失败步骤保留的产出片段长度（0 = 纯工具轮失败，无文本可留）
            logger.info('步骤终败（含 partialOutput）', {
              sessionId: this.sessionId,
              stepId,
              error: String(err).slice(0, 300),
              partialOutputLength: partialOutput.length,
            });

            // OBS（M1a）：步骤失败 phase（独立通道）
            void emitPdcaLiveEvent(
              'pdca:stage:phase',
              {
                sessionId: this.sessionId,
                taskId: this.taskId,
                projectId: this.projectId,
                planId: this.plan?.id,
              },
              {
                stage: 'execute',
                status: 'failed',
                stepId,
                message: String(err).slice(0, 200),
              }
            );

            // P2（08-09）：SSE 推送步骤失败
            this._broadcastStepProgress(
              stepId,
              'failed',
              i,
              subtasks.length,
              duration
            );

            // P0-2（2026-09-06）：pitfall 记录钩子（P1-2 注册表接入点，未注入 no-op）
            this.recordPitfall?.({
              stepId,
              taskId: this.taskId,
              description: task.description,
              error: String(err).slice(0, 500),
            });

            await handleError(err, {
              module: 'core:planDrivenLoop',
              action: 'executeStep',
              context: { sessionId: this.sessionId, stepId },
            });
            return 'failed'; // P0-2：本步终败，重试循环结束
          }
        }
      }
    } finally {
      // P0-1 真并行：本步结束（成功/终败/中止）即移出活跃集——abort 只中止仍在跑的实例
      this.activeStepLoops.delete(stepLoop);
    }

    this._notifyProgress();
    return 'ok';
  }

  /**
   * P3-2（复杂度清理）：构建**依赖前驱上下文**（从 `_executeOneStep` 逐字外移）。
   *
   * 只注入确实已产出的前驱文本（无文本/无依赖则不注入，遵守 B2 每步独立上下文的防污染意图）；
   * 前驱 failed/skipped 而无产出时由 `buildPredecessorSummary` 产出 `[DEPENDENCY_DEGRADED]`
   * 标注，并在此转成一行可拼进失败文案的说明。
   */
}
