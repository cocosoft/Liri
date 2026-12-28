/**
 * LongRunningTaskOrchestrator 字段/生命周期/报告基类（P3-3 #1824/#1828 自 LongRunningTaskOrchestrator.ts 抽出）
 */
import { resolveRoleModel } from './lro/pdcaRoleModel.js';
import { taskOrchestrator } from './TaskOrchestrator';
import type { Plan, PlanStep } from './TaskOrchestrator';
import { TaskStatus } from './types';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { LifecycleTracker } from './LifecycleTracker';
import type { LifecycleEvent, LifecyclePhase } from './LifecycleTracker';
import {
  recordPdcaLifecycle,
  type LoopStopReason,
} from './lro/pdcaLifecycle.js';
import {
  createAgentIsolation,
  throwIfAborted,
  registerIsolationToScope,
  alignTaskWorkspace,
} from '@modules/agent';
import { EffectScope } from '@modules/context';
import type { AuditReport } from './AuditReport';
import type { PlanReview, ReviewDecision } from './PlanReview';
import { createReviewGate } from './review/ReviewGate.js';
import type { ReviewGate, ReviewGateContext } from './review/ReviewGate.js';
import { GoalEvaluateGate } from './review/GoalEvaluateGate.js';
import { evaluateGoalDeviation } from './review/GoalDeviation.js';
import { emitGoalDeviation } from './goal/GoalEvents';
import { TAORLoop } from '@modules/query';
import { VerifierAgent, createVerifierAgent } from '@modules/query';
import { FileLockManager, fileLockManager } from './FileLockManager.js';
import {
  syncPdcaWorkItemStatus,
  readPdcaCheckpoint,
} from './PdcaWorkItemBridge';
import type { PdcaPhase } from '@modules/tasks/phases';
import { getToolRegistry, buildToolDefinitions } from '../tools/index.js';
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
import { watchSlowModelCall } from './lro/modelCallTrace.js';
import { recordDailyBudgetFromUsage } from '@modules/query/DailyBudgetManager';
import { guardExecutorWithDailyBudget } from './lro/executorBudgetGuard.js';
import {
  clearApprovedBlockedCommand,
  createTaskBlockedCommandLedger,
  type BlockedCommandEntry,
} from './lro/blockedCommandLedger.js';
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
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:longRunning');

export const activeOrchestrators = new Map<
  string,
  LongRunningTaskOrchestratorBase
>();

export abstract class LongRunningTaskOrchestratorBase {
  protected abstract _recordEscalation(step: PlanStep): Promise<void>;
  protected taskId: string;
  protected planId: string | null = null;
  protected phase: PdcaPhase = 'plan';
  protected lifecycle: LifecycleTracker;
  protected isolation: ReturnType<typeof createAgentIsolation>;
  /** T1.2: Agent 执行副作用作用域（dispose 时按 LIFO 释放） */
  protected scope: EffectScope;
  protected executor: ExecutorFn;
  /** §5 P1: 任务消息回写回调（runFullPdca 注入）与当前 sessionId */
  protected _onTaskMessage?: (sessionId: string, msgs: TaskMessage[]) => void;
  protected _sessionId: string | null = null;
  /** P2（§3.3）：任务启动时采样的策略快照（随 checkpoint 落盘；恢复时重放） */
  protected _policySnapshot?: TaskPolicySnapshot;
  /** P3：外层循环的 loop_key（阶段链 taskId）；仅内层 PDCA 由调用方显式设置 */
  protected _parentLoopKey?: string;
  /** B2：是否来自 demand（许愿式）会话（只影响 PLAN 阶段的验收标准前置校验） */
  protected _demand = false;
  /** S2（2026-08-13）：TAORLoop 步骤 token 累计（goal_metrics stage 行数据源） */
  protected _totalTokensTracked = 0;
  /** S2：任务开始时间（duration 计算） */
  protected _startedAt = 0;
  /** P1-2（2026-08-31）：当前 PDCA 循环 turn 预算上限（goal_metrics.max_turns 数据源） */
  protected _maxTurns = 0;
  /**
   * 2026-11-08（真机 `pdca_mw7qg094`）：已执行的 PDCA 轮次（**含续跑回填**，见 resume）。
   * 随状态投影与检查点落盘；`_runExecuteDecideLoop` 以它为起点（恢复后不重置）。
   */
  protected _iterations = 0;
  /** P1-3（2026-08-31）：目标级收敛判定门（对标 Hermes evaluate_after_turn，无状态可复用） */
  protected goalEvaluateGate = new GoalEvaluateGate();
  /**
   * D5（M6，2026-08-13）：阶段回退增量 replan 记录（escalate 时捕获缺陷清单）
   * 重开循环时注入"基线 + 缺陷清单 → 仅修订受影响部分"的增量 replan 指令。
   */
  protected _lastEscalations: EscalationRecord[] = [];
  /** LRO-13：阻塞命令台账（键 = 命令 + cwd + 策略版本；随 checkpoint 持久化，续跑短路） */
  protected _blockedCommands: BlockedCommandEntry[] = [];
  protected decisionAwait: Promise<ReviewDecision> | null = null;
  protected decisionResolve: ((d: ReviewDecision) => void) | null = null;
  protected auditReport: AuditReport | null = null;
  /** 3-1（2026-09-03）：PDCA 终态记忆回写防重（同任务仅写一次） */
  protected _memoryWriteDone = false;
  /** 方向4（2026-09-03）：GoalEvaluateGate 收敛判定捕获（评估关闭时不设；L7 三态含未决 undefined） */
  protected _goalEvaluation?: {
    converged: boolean | undefined;
    confidence: number;
    reason?: string;
  };
  /** 方向4（2026-09-03）：评估样例落库防重（同任务仅写一次） */
  protected _sampleWriteDone = false;
  /**
   * U-02（2026-10-19）：`/goal start` 显式创建的目标 id（可选）。
   * 终态时按 id 精确落定目标状态（同会话可能存在其他批次目标，不得按会话猜）。
   */
  protected _goalId?: string;
  // 1-1d（2026-09-03）：stepDurations[].tokens = 该步累计 token（跨 retry 累计），
  // 供 per-step 独立核算/审计聚合；总口径仍以 _totalTokensTracked 为准。
  protected stepDurations: Map<
    string,
    { startMs: number; endMs?: number; tokens?: number }
  > = new Map();
  /**
   * Phase 2: TAORLoop 统一编排器（统一编排已常驻，ENABLE_LOOP_V8_PHASE2 已退役——L5 清理 2026-09-06）
   */
  protected taorLoop?: TAORLoop;
  /**
   * D2（M3，2026-08-13）：每步独立 TAORLoop 工厂（BatchRunner 并行安全前提）
   * 注入工厂后 executeSingleStep 为每个步骤创建独立实例，杜绝共享实例状态串扰；
   * 未注入时回退共享 taorLoop 串行执行（现状零回归）。
   */
  protected taorLoopFactory?: StepLoopFactory;
  /** S2/B（2026-09-05，PR9）：步骤轮次预算乘子（resume 扩容续跑时=2）与累计次数 */
  protected _stepTurnsMultiplier: number = 1;
  protected _turnsExtensions: number = 0;
  protected _degradation = { used: false };
  /**
   * S4（PR9）/ 2026-10-17 修复：**在飞步骤 loop 集合**（中止级联 abort）。
   * 原实现是单槽 `_currentLoop`，并行批次（Promise.allSettled）只保留最后一个 ⇒
   * 中止/dispose 时其余在飞 loop 继续真实模型调用与工具执行（持续烧钱）。
   * 每个 loop 由步骤执行结束时的 release 回调移除（完成后不再被 abort）。
   * B6：公开只读句柄（补充需求需注入在飞私有 loop）。
   */
  readonly stepLoops = new Set<TAORLoop>();
  /**
   * Phase 4: VerifierAgent（双指标验证：CheckPassRate + Confidence）
   */
  protected verifier: VerifierAgent;
  /**
   * Phase 6: 文件级并发锁（多会话冲突保护）
   */
  readonly fileLockManager: FileLockManager;
  /**
   * ReviewGate（REVIEW + DECIDE 阶段组件）：
   * 默认从环境变量创建（PDCA_REVIEW_GATE 等），可 setReviewGate 注入自定义实现。
   * 决策结果（approve/retry/skip/escalate）仍由 decideStep 应用状态变更。
   */
  protected reviewGate: ReviewGate;

  constructor(taskId: string, executor?: ExecutorFn) {
    this.taskId = taskId;
    this.lifecycle = new LifecycleTracker();
    this.isolation = createAgentIsolation(taskId);
    // T1.2: 创建执行副作用作用域并登记隔离资源
    // （abort 最后登记 → dispose 时最先执行，与 AgentCleanup 旧语义一致）
    this.scope = new EffectScope();
    registerIsolationToScope(this.isolation, this.scope);
    this._recordLifecycle('created', TaskStatus.PENDING);
    this.verifier = createVerifierAgent({ enabled: true });
    this.fileLockManager = fileLockManager;
    this.reviewGate = createReviewGate();

    // P2-2：角色模型覆盖按编排器缓存（同一任务内不重复读 DB）
    const roleModelCache = new Map<string, string | null>();
    // 默认 executor：任务分工解析模型；PDCA 角色可由 agent_roles.model 覆盖
    const baseExecutor: ExecutorFn =
      executor ??
      (async (params) => {
        const model = await resolveRoleModel({
          roleId: params.roleId,
          taskType: params.taskType,
          cache: roleModelCache,
        });
        const { createAIService, AIMessageRole } = await import('@modules/ai');
        const service = createAIService({
          defaultModel: model,
          // 2026-11-08（真机 `pdca_mw7rsd9j`）：非 chat 管线须显式给归属会话 ID，
          // 否则 `llm_call_records.session_id` 恒为 'default'，任务用量无法归属。
          sessionId: this.taskId,
        });

        // 工具定义：先按角色派生的**真实名**挑 schema，再经 wire codec 出站
        // （冒号命名空间工具若原样下发会被 provider 400 拒绝）。
        // C9（2026-11-05）：并入调用方追加的合成工具（结构化输出，如 Planner 的 submit_plan）。
        const tools = buildToolDefinitions([
          ...getToolRegistry()
            .getToolSchemas()
            .filter((s) => params.tools.includes(s.name)),
          ...(params.extraTools ?? []),
        ]);

        // 2026-11-08（真机 `pdca_mw7t9rj9`）：慢调用要在**调用进行中**就留痕 ——
        // 返回后再比时长永远等不到"不返回"的情况，用户视角就是卡死。
        const stopSlowWatch = watchSlowModelCall({
          taskId: this.taskId,
          model,
          taskType: params.taskType,
          maxTokens: params.maxTokens,
        });
        const response = await service
          .generate(
            [
              { role: AIMessageRole.SYSTEM, content: params.systemPrompt },
              { role: AIMessageRole.USER, content: params.userPrompt },
            ],
            model,
            tools.length > 0
              ? {
                  tools,
                  ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
                }
              : params.maxTokens
                ? { max_tokens: params.maxTokens }
                : undefined
          )
          .finally(stopSlowWatch);

        // 2026-11-08（真机 `pdca_mw7q12pb`）：**空回答**必须留证 —— 此前只回 `content:''`，
        // 上层只能报 `empty-output`，看不出是「模型没输出」还是「输出预算被思考吃光」。
        // 这里把 finish_reason 与 token 用量打进日志（不改变返回语义）。
        const contentText = response.content ?? '';
        const toolCallCount = (response.tool_calls ?? []).length;
        if (!contentText.trim() && toolCallCount === 0) {
          logger.warn(
            'LLM 返回空内容（无 tool_call）—— 常见于思考型模型输出预算耗尽',
            {
              model,
              taskType: params.taskType,
              finishReason: response.finish_reason,
              maxTokens: params.maxTokens ?? null,
              usage: (response as { usage?: unknown }).usage,
            }
          );
        }

        // 记账唯一入口在 `AIServiceImpl.generate()` 内部（其内已记用量，带真实 providerId
        // 与实测延迟）——调用方**不得**再记一次。
        // 2026-11-05 修复：此处曾二次记账 ⇒ 每笔长程/子代理请求在
        // `cost_records` 落两行（同 token、同秒、不同 request_id），日预算 USD 闸门被翻倍吃掉。
        // （注意：本注释**故意不写函数调用形态**，避免被源码扫描型接线守卫误判为真实调用。）
        // 债四「换算接线」（2026-10-13）：模型表达式仍与记账同源。
        const turnModel = response.model || model || 'unknown';
        // R16（台账 L-14）：任务/子代理**非 chat 管线**用量计入每日预算
        recordDailyBudgetFromUsage(
          (response as { usage?: unknown }).usage,
          undefined,
          turnModel
        );
        // 回传 tool_calls —— 步骤工具可真实执行的前提（原实现只 return 文本）。
        return {
          content: response.content ?? '',
          toolCalls: (response.tool_calls ?? []).map((tc) => ({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          })),
          finishReason: response.finish_reason,
          // 2026-11-08（真机 `pdca_mw7rsd9j`）：把 provider `usage` 回传给调用方做**任务级统计**
          // （TAORLoop 的 token 累计只认 `usage.prompt_tokens`）。每日预算已在上方
          // `recordDailyBudgetFromUsage` 记过 ⇒ 包装器以 `accountUsage:false` 跳过重复计。
          ...(response.usage ? { usage: response.usage } : {}),
        };
      });

    // G-2/D（2026-10-11）：自定义与默认执行器**一律**经日预算收口（规划 / 步骤 / 验证 / 目标评估）。
    // 2026-11-08：`accountUsage` 区分默认执行器（内部已记账）与注入的自定义执行器（编排器代记）。
    this.executor = guardExecutorWithDailyBudget(baseExecutor, this.taskId, {
      accountUsage: executor !== undefined,
    });

    // 2026-10-08（真机实测暴露）：`ReviewGate` 的 VerifierAgent 从未注入模型 ⇒
    // `verify()` 命中 `!callModel` 的 fail-closed 分支（ESCALATE）⇒ 每步被判 failed、
    // **目标永不收敛**。此处复用同一 `executor`（同一模型路由，不禁用工具）作为验证器模型调用。
    const self = this;
    this.verifier.setCallModel(async function* (messages, _signal) {
      const res = normalizeExecutorResult(
        await self.executor({
          systemPrompt:
            '你是一个独立验证者。基于给定对话与工具执行结果，判断步骤是否达成验收标准，输出 JSON 验证结论。只读操作，不修改任何文件。',
          userPrompt: messages
            .map((m) => `[${m.role}] ${m.content}`)
            .join('\n\n'),
          tools: [],
          taskType: 'chat',
          roleId: 'verifier',
          isolation: self.isolation,
        })
      );
      yield { content: res.content };
    });
  }

  /** 设置阶段并同步 WorkItem 状态 */

  protected async setPhase(phase: PdcaPhase): Promise<void> {
    this.phase = phase;
    await syncPdcaWorkItemStatus(this.taskId, phase);
    await this._persistCheckpoint(); // P0(M2)：阶段变更即落盘步骤级快照（跨重启恢复）
  }

  /** lifecycle 统一记录入口（内存轨迹 + 审计转发 + loop_runs 终态；实现见 `./lro/pdcaLifecycle`） */
  protected _recordLifecycle(
    phase: LifecyclePhase,
    status: TaskStatus,
    detail?: string,
    stopReason?: LoopStopReason
  ): void {
    recordPdcaLifecycle({
      taskId: this.taskId,
      lifecycle: this.lifecycle,
      phase,
      status,
      detail,
      stopReason,
      pdcaPhase: this.phase,
      sessionId: this._sessionId ?? undefined,
      ...(this._parentLoopKey ? { parentLoopKey: this._parentLoopKey } : {}),
      policyVersion: this._policySnapshot?.commandPolicyVersion,
      startedAt: this._startedAt,
    });
  }
  getTaskId(): string {
    return this.taskId;
  }

  /**
   * P3：登记外层循环的 loop_key（阶段链 taskId）。
   *
   * 由 StageOrchestrator 的两个阶段执行器在 `runFullPdca` 之前显式调用；
   * 不注入运行上下文（隐式状态跨定时器 / 子代理不可靠）。
   */
  setParentLoopKey(parentLoopKey: string | undefined): void {
    this._parentLoopKey = parentLoopKey;
  }

  /** P0(M2)：编排状态落盘（实现见 `lro/checkpointPersist`） */
  protected async _persistCheckpoint(): Promise<void> {
    await persistPdcaCheckpoint({
      taskId: this.taskId,
      phase: this.phase,
      planId: this.planId,
      sessionId: this._sessionId,
      plan: this.planId ? taskOrchestrator.getPlan(this.planId) : undefined,
      lastEscalations: this._lastEscalations,
      blockedCommands: this._blockedCommands,
      totalTokens: this._totalTokensTracked,
      startedAt: this._startedAt,
      turnsExtensions: this._turnsExtensions,
      loopIteration: this._iterations,
      ...(this._policySnapshot ? { policySnapshot: this._policySnapshot } : {}),
      ...(this._demand ? { demand: true } : {}),
    });
  }
  getPhase(): PdcaPhase {
    return this.phase;
  }

  getPolicySnapshot(): TaskPolicySnapshot | undefined {
    return this._policySnapshot;
  }

  /** P2（§3.3）：恢复时重放（只收紧不放宽；缺快照 ⇒ 降级 `ask`） */
  protected _replayPolicySnapshot(sessionId: string, raw: unknown): void {
    replayTaskPolicySnapshot(this.taskId, sessionId, raw, (s) => {
      this._policySnapshot = s;
    });
  }

  getIsolation() {
    return this.isolation;
  }

  /**
   * Phase 2: 注入 TAORLoop 实例（启用统一编排）
   */
  setTAORLoop(loop: TAORLoop): void {
    this.taorLoop = loop;
    logger.info('[orchestrator] TAORLoop 已注入', {
      taskId: this.taskId,
      hasTAORLoop: !!this.taorLoop,
    });
  }

  /**
   * D2（M3，2026-08-13）：注入每步独立 TAORLoop 工厂（无依赖步骤批次并行的安全前提）
   * 工厂签名与 PdcaLauncher.deps.taorLoopFactory 一致：(sessionId) => TAORLoop。
   */
  setTAORLoopFactory(
    factory: (
      sessionId: string,
      opts?: { maxTurnsMultiplier?: number; privateInstance?: boolean }
    ) => TAORLoop
  ): void {
    this.taorLoopFactory = factory;
    logger.info('[orchestrator] TAORLoop 工厂已注入（每步独立实例，可并行）', {
      taskId: this.taskId,
    });
  }

  /**
   * 注入自定义 ReviewGate（REVIEW + DECIDE 阶段组件化挂载点）
   * 未注入时默认使用 createReviewGate()（按 PDCA_REVIEW_GATE 环境变量切换模式）。
   */
  setReviewGate(gate: ReviewGate): void {
    this.reviewGate = gate;
    logger.info('[orchestrator] ReviewGate 已注入', {
      taskId: this.taskId,
      gateName: gate.name,
    });
  }

  /** U-22/S3：审查/决策依赖（每次调用重建，全部为轻量引用） */
  protected stepReviewDeps(): StepReviewDecideDeps {
    return {
      taskId: this.taskId,
      planId: this.planId,
      sessionId: this._sessionId,
      isolation: this.isolation,
      executor: this.executor,
      verifier: this.verifier,
      reviewGate: this.reviewGate,
      getPlan: (planId) => taskOrchestrator.getPlan(planId) ?? null,
      recordLifecycle: (phase, status, detail) =>
        this._recordLifecycle(phase as LifecyclePhase, status, detail),
      recordEscalation: (step) => this._recordEscalation(step),
      reopenPlan: taskOrchestrator.reopenPlan.bind(taskOrchestrator),
      previousStepDurationMs: (stepId) => {
        const d = this.stepDurations.get(stepId);
        return d?.endMs ? d.endMs - d.startMs : undefined;
      },
      takeDegradation: (c) => takeOneShotDegradation(this._degradation, c),
    };
  } /**
   * Phase 1: PLAN（U-22/S1 外移；实现在 `./lro/planPhase`，行为等价搬迁）。
   */

  protected reportView(): PdcaReportView {
    return {
      taskId: this.taskId,
      planId: this.planId,
      phase: this.phase,
      decisionAwait: this.decisionAwait,
      auditReport: this.auditReport,
      lifecycle: this.lifecycle.getHistory(),
      iterations: this._iterations,
      workspace: this.isolation.workspace,
      stepDurations: this.stepDurations,
    };
  }

  generateReport(): AuditReport {
    const result = renderAuditReport(this.reportView());
    return result;
  }

  /**
   * BUG 修复: 将审计报告持久化到文件，重启后可恢复。
   * 保存路径: ~/.pyapp/data/task-audits/{taskId}.json
   */
  protected persistAuditReport(report: AuditReport): void {
    persistAuditReportFile(report);
    emitPdcaReceiptFromAudit(
      report,
      Boolean(this._onTaskMessage),
      this._demand
    );
  }

  // ─── 状态查询 ───────────────────────────────────────

  getStatus(): PdcaStatus {
    const result = projectPdcaStatus(this.reportView());
    return result;
  }

  /** 获取 PDCA 监控指标 */
  getMetrics(): PdcaMetrics {
    const result = projectPdcaMetrics(this.reportView());
    return result;
  }

  /**
   * D4（M4，2026-08-13）：TAORLoop token 累计值（阶段边界结算 → 成本护栏数据源）
   * 供 StageOrchestrator 在每阶段结束时显式回写父级 totalTokens。
   */
  getTokenUsage(): number {
    return this._totalTokensTracked;
  }

  /**
   * 2026-11-08（真机 `pdca_mw6m1mg8`）：审批通过 ⇒ 解除该命令的台账结论（否则续跑第一步
   * 就被 `[BLOCKED_REPLAY]` 短路，批准了也永远跑不起来）。
   */

  protected requirePlan(): Plan {
    if (!this.planId) {
      throw new AppError(
        'No plan associated with this orchestrator',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'PDCA_NO_PLAN'
      );
    }
    const plan = taskOrchestrator.getPlan(this.planId);
    if (!plan) {
      // Plan 已被删除，清理自身
      this.dispose();
      throw new AppError(
        `Plan ${this.planId} no longer exists, orchestrator disposed`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'PDCA_PLAN_DELETED'
      );
    }
    return plan;
  }

  /** S4（PR9，③）：会话级联中止用（_closeSessionPdca 过滤本会话 orchestrators） */
  getSessionId(): string | null {
    return this._sessionId;
  }

  // ─── 生命周期 ───────────────────────────────────────

  protected _recordGoalStageMetric(stageId: string): Promise<void> {
    const metrics = this.getMetrics();
    // spec §45：实现外迁 `./lro/terminalHooks`；此处仅注入宿主状态（调用点不变）。
    // 返回值供终态收口点串接**偏差判定**（T-②02：落库 → 读回 → 判定，顺序由调用方保证）
    return recordGoalStageMetric({
      taskId: this.taskId,
      sessionId: this._sessionId,
      stageId,
      maxTurns: this._maxTurns,
      totalSteps: metrics.totalSteps,
      totalTokens: this._totalTokensTracked,
      durationMs: this._startedAt > 0 ? Date.now() - this._startedAt : 0,
      plan: this.requirePlan(),
    });
  }

  /**
   * T-②06 阶段 2（2026-10-03）：PDCA 终态 ⇒ **经验自动演化**（聚合式，跨任务）。
   *
   * 读评审样本（`queryReviewSamples`）→ 归纳（LLM）→ 写回产物（提示覆盖层 / 技能侧车）
   * + 审计事件 `evolution/applied`（`.trae/specs/adaptation-writeback-evolution.md` §3.3）。
   *
   * **聚合语义**：读的是**全量历史失败样本**（不局限于本次任务）⇒ 与 `_persistReviewSample`
   * 的 fire-and-forget 之间**无需严格顺序**（本批样本可下次纳入；防抖保证不重复演化）。
   * 失败经 `handleError` 留痕，不阻断收尾（CS03）。
   */
  protected _runAdaptationEvolution(): void {
    runAdaptationEvolutionHook({
      taskId: this.taskId,
      sessionId: this._sessionId,
    });
  }

  /**
   * T-②02（2026-10-03）：PDCA 终态**目标偏差判定**（`.trae/specs/goal-metrics-closure.md` T1/T2）。
   *
   * 只读查询 → 纯函数判定 → 落事件 + 结构化日志（不新增状态迁移）：
   *   ① 读 `goal_metrics` 的 stage 行（`queryStageMetrics`，补齐其**零生产消费方**）；
   *   ② `evaluateGoalDeviation`（纯函数，`tasks/review/GoalDeviation.ts`）算 turn 预算消耗速率；
   *   ③ 越既有阈值（`UNIFIED_THRESHOLDS`）⇒ `emitGoalDeviation` 落 `goal/deviation` + INFO 日志。
   *
   * **时机**：在 `_recordGoalStageMetric` 落库**之后**（从持久层读回真相，对齐 §1.6 Write-Ahead）
   * —— 故只在本文件两个终态点（completed / aborted）串接调用。
   * 失败经 `handleError` 统一留痕，**不阻断**主流程（CS03：观测面失败不反灌业务）。
   */
  protected async _evaluateGoalDeviation(): Promise<void> {
    await evaluateGoalDeviationHook({
      taskId: this.taskId,
      sessionId: this._sessionId,
    });
  }

  /** 3-1：PDCA 终态轻量记忆回写（幂等 guard 留宿主；实现与取舍见 `./lro/terminalHooks`）。 */
  protected _persistMemoryFromAudit(outcome: 'completed' | 'aborted'): void {
    if (this._memoryWriteDone) return;
    this._memoryWriteDone = true;
    // spec §45：幂等 guard 留在宿主（写宿主状态），实现外迁 `./lro/terminalHooks`
    persistMemoryFromAudit({
      taskId: this.taskId,
      planId: this.planId,
      outcome,
    });
  }

  /** 方向4：PDCA 终态落任务级评估样例（幂等 guard 留宿主；实现见 `./lro/terminalHooks`）。 */
  protected _persistReviewSample(
    stage: 'pdca_completed' | 'pdca_aborted'
  ): void {
    if (this._sampleWriteDone) return;
    this._sampleWriteDone = true;
    const metrics = this.getMetrics();
    // spec §45：幂等 guard 留在宿主；实现外迁 `./lro/terminalHooks`
    persistReviewSample({
      taskId: this.taskId,
      planId: this.planId,
      sessionId: this._sessionId,
      stage,
      reviewPassRate: metrics.reviewPassRate,
      totalTokens: this._totalTokensTracked,
      durationMs:
        this._startedAt > 0 ? Date.now() - this._startedAt : undefined,
      goalEvaluation: this._goalEvaluation,
    });
  }

  async shutdown(): Promise<void> {
    this.dispose();
  }

  /**
   * 清理资源，从活跃列表移除（幂等）
   */
  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;

    // 1. 中止所有异步操作
    this.isolation.abort('Orchestrator disposed');

    // 1.1（2026-10-17）：dispose 同样要中止在飞步骤 loop（会话拆除 / 24h 清理 /
    // plan 被删除都会走到这里）——原实现只 dispose 共享 taorLoop，私有实例继续烧模型。
    for (const loop of this.stepLoops) {
      try {
        void loop.abort();
      } catch {
        // dispose 容错：单个 loop 取消失败不阻断清理
      }
    }
    this.stepLoops.clear();

    // 1.5 T1.2: 释放执行副作用作用域（abort/文件/沙箱按 LIFO 释放，
    //    dispose 幂等 + 内部容错上报，不阻断主流程）
    void this.scope.dispose();

    // 2. 清理 TAORLoop 实例
    if (this.taorLoop) {
      try {
        (this.taorLoop as any).dispose?.();
      } catch {
        // dispose 清理失败不影响主流程（非关键路径）
      }
    }

    // 3. 清理 LifecycleTracker
    this.lifecycle.clear();

    // 4. 释放所有文件锁
    const released = this.fileLockManager.releaseAll(this.taskId);
    if (released > 0) {
      logger.info('File locks released on dispose', {
        taskId: this.taskId,
        count: released,
      });
    }

    // 5. 从活跃列表移除
    activeOrchestrators.delete(this.taskId);

    logger.info('LongRunningTaskOrchestrator disposed', {
      taskId: this.taskId,
      planId: this.planId,
    });
  }

  protected _disposed = false;
}
