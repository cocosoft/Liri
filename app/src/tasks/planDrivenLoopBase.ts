/**
 * PlanDrivenLoop 字段/生命周期/进度辅助基类（P3-3 #1824/#1828 自 PlanDrivenLoop.ts 抽出）
 */
import { resolveBroadcast } from '@openliri/kernel';
import { TAORLoop } from '@modules/query/TAORLoop.js';
import type { TAORLoopDeps } from '@modules/query/TAORLoop.js';
import type { ChatMessage } from '@modules/ai';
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
  buildPlanLoopResult,
  type BlockedStepInfo,
  type PlanDrivenLoopResult,
  type StepResult,
  type StepState,
} from './lro/planLoopResult.js';
import { buildStepPrompt } from './lro/stepPromptAssembly.js';
import { projectCheckpointSteps } from './lro/checkpointPersist.js';
import type { Plan, PlanProgress } from './TaskOrchestrator.js';
import { auditPlanStatusChange } from './plan/planStatusAudit';
import {
  scheduleTopoBatches,
  computeTopoSkips,
  type TopoTaskStatus,
} from './topoBatches.js';
import {
  buildFastPathPolicy,
  type FastPathPolicy,
} from '@shared/types/fast-path';
import { resolveFastPathPolicy } from './fastPathPolicy';
import {
  DEFAULT_ESCALATE_FAILURE_RATE,
  DEFAULT_ESCALATE_MIN_SAMPLES,
  getTaskOutcomeLedger,
  shouldEscalateGranularity,
  TaskOutcomeLedger,
} from './behaviorFeedback.js';
import type { PlanPathKind } from './behaviorFeedback.js';
import {
  buildPredecessorSummary,
  MAX_CONSECUTIVE_BLOCKED_STEPS,
} from './planDrivenLoopSupport';
import type {
  TAORLoopFactoryOptions,
  PlanDrivenLoopConfig,
} from './planDrivenLoopSupport';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:planDrivenLoop');

export abstract class PlanDrivenLoopBase {
  protected taorLoop: TAORLoop;
  /** P0-1 真并行（2026-09-06）：每步独立实例工厂（未注入 → 全 run 复用 this.taorLoop 串行） */
  protected taorLoopFactory?: (
    sessionId: string,
    opts?: TAORLoopFactoryOptions
  ) => TAORLoop;
  protected deps: TAORLoopDeps;
  protected sessionId: string;
  /** P0-1 真并行（2026-09-06）：批次并行中在跑的每步实例集——abort 需逐个中止 in-flight LLM */
  protected activeStepLoops: Set<TAORLoop> = new Set();
  /** D2（2026-09-17）：run 级已派发步骤实例集——工厂注入时每步必须独立实例，
   *  若工厂忽略 privateInstance 复用缓存实例则此 Set 命中重复 → 断言告警（真并行防践踏护栏） */
  protected runStepLoops: Set<TAORLoop> = new Set();
  /** OBS/C3（2026-09-06）：任务实体/项目归属（stage 事件透传） */
  protected taskId?: string;
  protected projectId?: string;
  /** P0-2（2026-09-06）：pitfall 记录钩子 */
  protected recordPitfall?: (rec: {
    stepId: string;
    taskId?: string;
    description: string;
    error: string;
  }) => void;
  /** Teamwork P2b（2026-09-06）：历史 pitfall 检索注入 */
  protected pitfallRetriever?: (ctx: { description: string }) => string;
  /** Teamwork P2b：本次 decompose run 检索到的同类失败经验（注入首步 prompt） */
  protected _pitfallContext: string = '';
  protected enableAutoDecompose: boolean;
  /** D3 二期：按既有计划续跑（`undefined` = 既有行为） */
  protected resumePlanId?: string;
  protected decomposer?: TaskDecomposer;
  protected onStepProgress?: (progress: PlanProgress) => void;
  protected onStepComplete?: (result: StepResult) => void;
  /** T-②05：本次 run 生效的快速路径判据（构造时定：注入优先，否则读配置） */
  protected fastPathPolicy: FastPathPolicy;
  /** 13-P2-2：任务结果账本 + 分桶键 + 升级判据 */
  protected outcomeLedger: TaskOutcomeLedger;
  protected outcomeKey: string;
  protected escalateMinSamples: number;
  protected escalateFailureRate: number;
  /** LRO-11：长任务信号强制分解（压过消息长度门） */
  protected forceDecompose: boolean;
  /** P0-1 跟进：复杂度门判定专用文本（用户原话；缺省退回 `run()` 入参） */
  protected readonly classificationSource?: string;
  /** P0-1：许愿式（demand）会话 —— 分解结果必须带可判定验收标准 */
  protected readonly demand: boolean;
  /** LRO-11：执行模式确定回调（simple / decomposed / direct） */
  protected onModeDecided?: (mode: 'simple' | 'decomposed' | 'direct') => void;

  protected plan: Plan | null = null;
  protected stepResults: StepResult[] = [];
  /**
   * P2-5（2026-11-28，台账 L15584）：本次 run 内**已重跑过**的非收敛失败步骤。
   * 每步只给它一次计划级重跑机会，避免"aborted ⇒ 重跑 ⇒ 再 aborted"的循环。
   */
  protected readonly rerolledStepIds = new Set<string>();
  protected startTime: number = 0;
  protected totalTokens: number = 0;
  protected aborted: boolean = false;
  /** PR8（#9）：run 级 token 预算耗尽标志（成本护栏中止，按 failed 收尾） */
  protected budgetExhausted: boolean = false;
  /** 2026-11-02：连续自述"受阻"的步数（达 `MAX_CONSECUTIVE_BLOCKED_STEPS` ⇒ 熔断剩余步骤） */
  protected _consecutiveBlockedSteps: number = 0;
  /** 2026-11-13：本次 run 是否因"工具等待审批"暂停（不终态化、不熔断剩余步骤） */
  protected pausedForApproval: boolean = false;
  /**
   * P2-2（2026-11-06）：本次 run 的**完整任务源**（用户原话 + 助手计划正文）。
   *
   * 为什么不用 `plan.description`：Plan 实体的 description 截断到 200 字（UI 标题口径），
   * 用它做步骤 prompt 的"总体目标锚点"时，计划正文在第 200 字后被丢掉。
   */
  protected planSource: string = '';
  /** P2-2：会话工作区（与工具 cwd 同源；未注入则步骤 prompt 不写该行） */
  protected readonly workspacePath?: string;

  constructor(config: PlanDrivenLoopConfig) {
    this.taorLoop = config.taorLoop;
    this.taorLoopFactory = config.taorLoopFactory;
    this.deps = config.deps;
    this.sessionId = config.sessionId;
    this.taskId = config.taskId;
    this.projectId = config.projectId;
    this.workspacePath = config.workspacePath;
    this.recordPitfall = config.recordPitfall;
    this.pitfallRetriever = config.pitfallRetriever;
    this.enableAutoDecompose = config.enableAutoDecompose === true;
    this.resumePlanId = config.resumePlanId;
    this.onStepProgress = config.onStepProgress;
    this.onStepComplete = config.onStepComplete;
    // T-②05：判据在构造时**定一次**（注入优先；否则读 GlobalConfig.fastPath，缺省回退默认）
    this.fastPathPolicy = config.fastPathPolicy ?? resolveFastPathPolicy();
    // 13-P2-2：回流账本/分桶键/判据（缺省全局单例 + 默认阈值）
    this.outcomeLedger = config.outcomeLedger ?? getTaskOutcomeLedger();
    this.outcomeKey = config.outcomeKey ?? 'pdl_default';
    this.escalateMinSamples =
      config.escalateMinSamples ?? DEFAULT_ESCALATE_MIN_SAMPLES;
    this.escalateFailureRate =
      config.escalateFailureRate ?? DEFAULT_ESCALATE_FAILURE_RATE;
    // LRO-11：长任务信号压过长度门 + 执行模式回调（缺省不启用，行为零变化）
    this.forceDecompose = config.forceDecompose === true;
    this.demand = config.demand === true;
    this.classificationSource = config.classificationSource;
    this.onModeDecided = config.onModeDecided;

    if (config.decomposerProvider) {
      this.decomposer = new TaskDecomposer(null, config.decomposerProvider);
    }
  }

  // ─── 公开 API ────────────────────────────────────────

  /**
   * 运行计划驱动循环
   * @param userMessage 用户消息
   * @returns 汇总结果
   */

  protected abstract _executeOneStep(
    task: DecompositionResult['subTasks'][number],
    subtasks: DecompositionResult['subTasks'],
    i: number,
    stepId: string,
    idxById: Map<string, number>,
    stepOutputs: Map<string, string>,
    depStatusById: ReadonlyMap<string, TopoTaskStatus>
  ): Promise<TopoTaskStatus>;

  getProgress(): PlanProgress | null {
    if (!this.plan) return null;
    return taskOrchestrator.getPlanProgress(this.plan.id) ?? null;
  }

  /** 中止执行（BUG-3 修复 2026-08-23：终态化当前 running 步骤，幂等） */
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    // 终态化当前 running 步骤——否则 plan.status 永久 running、刷新后 planRestore
    // 恢复"执行中"卡死。异常中止（runCollect 抛错）由 catch 分支的 aborted 守卫
    // 避免把 cancelled 误标为 failed。
    const runningStep = this.plan?.steps.find((s) => s.status === 'running');
    if (runningStep) {
      taskOrchestrator.markStepCancelled(runningStep.id, '用户中止');
      // S3 修复（2026-08-23）：广播 cancelled 到前端 SSE（步骤级即时反馈"已取消"，
      // 前端已支持 cancelled 渲染；plan:completed 由循环 break 后补发）
      if (this.plan) {
        this._broadcastStepProgress(
          runningStep.id,
          'cancelled',
          this.plan.steps.indexOf(runningStep),
          this.plan.steps.length
        );
      }
    }
    // S2 修复（2026-08-23）：取消 in-flight LLM 调用——TAORLoop.abort() 中止其内部
    // AbortController，所有透传该 signal 的 LLM 请求被取消（不只跳循环，避免成本
    // 继续烧）。不保存检查点（用户中止 = 放弃语义，与 markStepCancelled 一致）。
    // M-L1（2026-09-17）：abort 为 async，void 前缀不处理 rejection → 补 .catch()
    void this.taorLoop.abort(false).catch((err) => {
      logger.warn('中止主 TAORLoop 失败', { error: String(err) });
    });
    // P0-1 真并行（2026-09-06）：批次并行中每步持独立 TAOR 实例——主实例 abort 覆盖
    // 不到它们，需遍历活跃集逐个中止（否则并行的 in-flight LLM 继续烧成本）
    // M-L2（2026-09-17）：clear() 改逐项 delete——批内步骤异步结束可能已启动下一批
    // 并 add 新实例；clear() 会连新实例一并清出集合而不被中止（中止丢失）。逐项
    // delete 仅移除本次遍历已 abort 的实例，Set 迭代器允许删除当前项。
    for (const loop of this.activeStepLoops) {
      void loop.abort(false).catch((err) => {
        logger.warn('中止并行步骤 TAORLoop 失败', { error: String(err) });
      });
      this.activeStepLoops.delete(loop);
    }

    // PR2（#2，2026-09-05）：终态化剩余 pending/running 步骤——否则 plan 永久
    // running（ghost plan：刷新/恢复卡死）。运行中步骤已在上方 markStepCancelled，
    // 此处处理其余步骤并显式置 plan=aborted（复用 LRTO 访问 savePlan 的先例）。
    const plan = this.plan;
    if (plan && plan.status !== 'completed' && plan.status !== 'aborted') {
      let changed = false;
      for (const step of plan.steps) {
        if (step.status === 'running' || step.status === 'pending') {
          step.status = 'cancelled';
          if (!step.error) step.error = '用户中止';
          changed = true;
        }
      }
      if (changed || plan.status === 'running' || plan.status === 'pending') {
        auditPlanStatusChange(plan, 'aborted', 'pdl_user_abort');
        plan.status = 'aborted';
        plan.completedAt = new Date().toISOString();
        (
          taskOrchestrator as unknown as {
            savePlan(p: unknown): void;
          }
        ).savePlan(plan);
      }
    }
  }

  // ─── 私有方法 ─────────────────────────────────────────

  /**
   * 13-P2-2：结果分桶键（`<outcomeKey>::<path>`）——按路径隔离，
   * 否则升级后走的 decomposed/direct 失败会污染 simple 桶信号。
   */
  protected _ledgerKey(path: PlanPathKind): string {
    return `${this.outcomeKey}::${path}`;
  }

  /**
   * 13-P2-2：把本次 run 结果记入账本，并原样返回结果（供 return 处一行包裹）。
   * 成功 = 无失败步 且 未中止 且 未耗尽预算。
   */
  protected _recordOutcome(
    path: PlanPathKind,
    result: PlanDrivenLoopResult
  ): PlanDrivenLoopResult {
    const success =
      result.failedSteps === 0 &&
      result.aborted !== true &&
      result.budgetExhausted !== true;
    this.outcomeLedger.record(this._ledgerKey(path), { path, success });
    return result;
  }

  /**
   * B1（2026-09-04）：统一以 messages+deps 驱动 TAORLoop。
   * 此前 runCollect({prompt}) 走 TAORLoop 的 prompt 兜底分支——空壳 deps
   * （executeTools 返回 []）覆盖构造注入，快速路径步骤"空转不执行工具"。
   * P0-1 真并行（2026-09-06）：可指定实例执行（每步独立实例），缺省用主实例 this.taorLoop。
   */
  protected _runCollect(prompt: string, loop: TAORLoop = this.taorLoop) {
    return loop.runCollect({
      messages: [{ role: 'user', content: prompt }] as ChatMessage[],
      deps: this.deps,
      // A 阶段一（2026-09-05）：PDL 目标运行随行声明 run 级归属 → TAOR checkpoint
      // 落库 kind='goal'，Durable Resume 跳过（goal 会话走 /goal 恢复，防普通对话污染）。
      ctxKind: 'goal',
    });
  }

  /** 直接执行（不分解） */

  protected _buildStepDependencyContext(params: {
    task: { dependsOn?: string[] };
    subtasks: DecompositionResult['subTasks'];
    idxById: Map<string, number>;
    stepOutputs: Map<string, string>;
    depStatusById: ReadonlyMap<string, TopoTaskStatus>;
    stepId: string;
  }): { predecessorSummary: string; degradedNote: string } {
    const { task, subtasks, idxById, stepOutputs, depStatusById, stepId } =
      params;

    const { summary: predecessorSummary, degraded: degradedDeps } =
      buildPredecessorSummary(
        (task.dependsOn ?? []).map((depId) => {
          const depIdx = idxById.get(depId);
          if (depIdx === undefined || depIdx >= subtasks.length) {
            return { description: depId, output: '' };
          }
          const depStepId = this.plan?.steps[depIdx]?.id;
          return {
            description: subtasks[depIdx]?.description ?? depId,
            output: depStepId ? (stepOutputs.get(depStepId) ?? '') : '',
            status: depStatusById.get(depId),
          };
        })
      );
    const degradedNote = degradedDeps.length
      ? `[DEPENDENCY_DEGRADED] 前驱 ${degradedDeps.join('、')} 未产出可用结果，本步在输入不完整的情况下继续执行`
      : '';
    if (degradedNote) {
      logger.warn(
        '步骤在依赖降级（前驱失败/被阻断）下继续执行（13-P1-1 Step 1）',
        {
          sessionId: this.sessionId,
          planId: this.plan?.id,
          stepId,
          degradedDeps,
        }
      );
    }

    return { predecessorSummary, degradedNote };
  }

  /** 构建步骤执行的 prompt（2026-11-28：实现外移到 `./lro/stepPromptAssembly`，此处只注入 run 上下文） */
  protected _buildStepPrompt(
    task: { id: string; description: string },
    allTasks: Array<{ id: string; description: string }>,
    index: number,
    predecessorSummary?: string,
    retryError?: string
  ): string {
    return buildStepPrompt({
      task,
      allTasks,
      index,
      predecessorSummary,
      retryError,
      planSource: this.planSource,
      planDescription: this.plan?.description,
      workspacePath: this.workspacePath,
      pitfallContext: this._pitfallContext,
    });
  }

  /** 通知进度更新 */
  protected _notifyProgress(): void {
    if (!this.plan || !this.onStepProgress) return;
    const progress = taskOrchestrator.getPlanProgress(this.plan.id);
    // 触发时机日志：每次进度通知的完整快照（含回调是否存在，排查档位切换时机的直接依据）
    logger.info('PlanDrivenLoop _notifyProgress 触发', {
      sessionId: this.sessionId,
      planId: this.plan.id,
      ...(progress ?? {}),
      hasCallback: Boolean(this.onStepProgress),
      at: Date.now(),
    });
    if (progress) this.onStepProgress(progress);
  }

  /** P2（08-09）：广播 TaskCard 初始数据到前端 SSE */
  protected _broadcastTaskCard(
    subtasks: Array<{ id: string; description: string; dependsOn?: string[] }>
  ): void {
    if (!this.plan) return;
    const tasks = subtasks.map((t, i) => ({
      id: this.plan!.steps[i]?.id || t.id,
      name: t.description,
      status: 'pending' as const,
      dependsOn: t.dependsOn || [],
    }));
    this._emitSSE('plan:task_card', {
      planId: this.plan.id,
      sessionId: this.sessionId,
      title: this.plan.description,
      tasks,
      status: 'executing',
    });
  }

  /** P2（08-09）：广播单步进度到前端 SSE */
  protected _broadcastStepProgress(
    stepId: string,
    status: 'completed' | 'failed' | 'cancelled' | 'in_progress',
    stepIndex: number,
    totalSteps: number,
    durationMs?: number
  ): void {
    if (!this.plan) return;
    const progress = taskOrchestrator.getPlanProgress(this.plan.id);
    this._emitSSE('plan:step_progress', {
      planId: this.plan.id,
      sessionId: this.sessionId,
      stepId,
      status,
      stepIndex,
      totalSteps,
      durationMs,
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

  /** P2（08-09）：动态 import broadcastEvent 避免循环依赖；2026-09-30 D-121 改经 core SPI 端口 */
  protected async _emitSSE(
    event: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    try {
      resolveBroadcast().broadcast(event, payload);
    } catch {
      // @ignore-catch — SSE 广播失败不影响任务执行
    }
  }

  /** 构建最终结果（2026-11-28：实现随类型外移到 `./lro/planLoopResult`，此处只投影本次 run 状态） */
  protected _buildResult(
    decomposed: boolean,
    stepResults: StepResult[],
    totalSteps: number = stepResults.length,
    blockedSteps: readonly BlockedStepInfo[] = []
  ): PlanDrivenLoopResult {
    return {
      ...buildPlanLoopResult({
        decomposed,
        stepResults,
        totalSteps,
        blockedSteps,
        pausedForApproval: this.pausedForApproval,
        aborted: this.aborted,
        budgetExhausted: this.budgetExhausted,
        totalTokens: this.totalTokens,
        startTime: this.startTime,
      }),
      planSteps: projectCheckpointSteps(this.plan ?? undefined),
    };
  }
}
