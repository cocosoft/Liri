/**
 * TAORLoop — TAOR (Think-Act-Observe-Repeat) 循环编排器
 *
 * Phase 2 正式激活。整合 TokenBudget、StopHooks、LoopDetector、ErrorRecovery、
 * ContextTracker、Checkpoint、CircuitBreaker、RunLogger 等子模块。
 * ChatManager 和 PDCA 通过 TAORLoopDeps 依赖注入委托循环编排。
 *
 * 支持中断恢复（checkpoint/resume）机制。
 */

import { configManager } from '@openliri/infra/config';
// C1（2026-10-09）：taor id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { getLogger } from '@openliri/infra/monitoring';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { recordTaorLoopRun } from './taor/loopRunReport.js';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
// B2-3（2026-09-23）：文案**唯一来源**；2026-10-21 模板下沉 `constants/goalTemplates`
//（零依赖叶子）⇒ query 直连子路径，不再需要任何跨层例外（Spec §5.3.1）。
import { renderGoalTemplate } from '@openliri/infra/constants/goalTemplates';
// 阶段 A（N-28 修复）：yield 轮次登记（与 stream 路径 ReActToolLoop 共用同一实现）
import { registerYieldFromResults } from '@modules/session/yield';
import { RoundProgressTracker } from './taor/roundProgress.js';
import { guardFileIoAccesses, hasAwaitingApproval } from './taor/helpers.js';
import { messageProjector } from '@modules/context-engine/projection/MessageProjector';
import { resolveContextWindow } from '@openliri/infra/utils/ContextWindowResolver';
import {
  createFragment,
  renderFragment,
  FRAGMENT_KIND_FIELD,
} from '@modules/context-engine/fragments/ContextualFragment';
import { resolveToolParamNames } from '@openliri/tool/ToolRegistry';
import {
  TokenBudgetController,
  TokenBudgetStatus,
  type TokenBudgetState,
  getDefaultTokenBudget,
} from '@modules/tokenBudget';
// 2026-10-01 D-144：core 的 TokenBudgetController 改为 DI ⇒ 由本层注入精确估算器
import { estimateTokens } from '@modules/tokenBudget/tokenizer/TokenEstimator.js';
import type { TokenBudgetConfig } from './TokenBudget.js';
import { StopHookManager, DEFAULT_STOP_HOOK_PRIORITIES } from './StopHooks.js';
import type { StopHook, StopHookContext, StopHookReason } from './StopHooks.js';
import type { QueryEngine } from './QueryEngine.js';
import { ContextTracker } from './context/ContextTracker.js';
import type { CompressionRecord } from './context/ContextTracker.js';
import { TAORPhase } from './types.js';
import type {
  TAORCheckpoint,
  TAORCheckpointKind,
  TAORCheckpointStorage,
} from './types.js';
import { createLoopDetector } from './LoopDetector.js';
import type { LoopDetector } from './LoopDetector.js';
import { createErrorRecoveryManager } from './ErrorRecoveryManager.js';
import type { ErrorRecoveryManager } from './ErrorRecoveryManager.js';
import { createCircuitBreaker } from './CircuitBreaker.js';
import type { CircuitBreaker } from './CircuitBreaker.js';
import { createRunLogger, RunLogger } from './RunLogger.js';
import { createPathGuard } from './PathGuard.js';
import type { PathGuard } from './PathGuard.js';
import { createFileIOLoopDetector } from './FileIOLoopDetector.js';
import type { FileIOLoopDetector } from './FileIOLoopDetector.js';
import {
  DailyBudgetManager,
  createDailyBudgetManager,
  getDailyBudget,
} from './DailyBudgetManager.js';
import { VerifierAgent, createVerifierAgent } from './VerifierAgent.js';
import type { VerifierAgentConfig } from './VerifierAgent.js';
import { FileTAORCheckpointStorage } from './FileTAORCheckpointStorage.js';
import * as ckptLifecycle from './checkpointStorageLifecycle.js';
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import type { RawToolResult } from './ReActLoop.js';
// LRO-D5（2026-10-26）：跳过回填抽到叶子模块；结果映射用 ReActLoop.toToolResultEntries
import { fillSkippedResults } from './taor/roundResults.js';
import { buildTaorToolMessage } from './taor/toolMessages.js';
import { shrinkOversizedRawResults } from './taor/toolResultBudget.js';
import { ReActLoop, toToolResultEntries } from './ReActLoop.js';
import type {
  ReActEvent,
  ReasonResult,
  ActResult,
  ToolCallEntry,
  ToolResultEntry,
  SteeringEntry,
  TerminationReason,
} from './ReActLoop.js';
// 2026-10-08（§1.6 红线审计修复）：steering 来源联合（单一事实源在 session 载荷契约）
import type { SteeringSource } from '@modules/session/types/eventPayloads';

// 大文件拆分（spec file-size-debt-partition-plan §42）：类型契约 / 内存检查点存储 /
// 默认停止钩子 / trace 助手外迁 `./taor/*`；下列 re-export **保持公开面不变**
// （外部 7 处消费者仍从本文件或 `@modules/query` 取用同名导出）。
import {
  createTAORLoopDeps,
  type TAORLoopDeps,
  type TAORInput,
  type TAORLoopConfig,
  type TAORLoopResult,
  type TAORPhaseCallback,
} from './taor/types.js';
import {
  TAOR_EMPTY_RETRY_INSTRUCTION,
  TAOR_PLANNING_ONLY_RETRY_INSTRUCTION,
  TAOR_PLANNING_ONLY_RE,
  truncateForTrace,
  mapTaorStopReasonToTermination,
  injectTaorSteering,
  checkSteeringMessage,
  resolveAgentMaxOutputTokens,
  nextDoubledOutputCap,
  ensureContextWithinBudget,
  truncateMessagesHead,
} from './taor/helpers.js';
import { registerDefaultStopHooks, runStopHooks } from './taor/stopHooks.js';
import { injectTaorTurnMeter } from './taor/turnMeter.js';
import { extractPendingToolCallsFromMessages } from './taor/pendingToolCalls.js';
import {
  handleTaorBudgetExhaustion,
  handleTaorGuardSuspend,
} from './taor/budgetSuspendHook.js';
export type {
  TAORInput,
  TAORPhaseInfo,
  TAORLoopConfig,
  TAORLoopResult,
  TAORPhaseCallback,
  TAORLoopDeps,
} from './taor/types.js';
export { createTAORLoopDeps } from './taor/types.js';
export { MemoryCheckpointStorage } from './taor/MemoryCheckpointStorage.js';
export { mapTaorStopReasonToTermination } from './taor/helpers.js';
const logger = getLogger('query:taorLoop');
// （回合质量重试指令常量 `TAOR_EMPTY_RETRY_INSTRUCTION` /
//  `TAOR_PLANNING_ONLY_RETRY_INSTRUCTION` / `TAOR_PLANNING_ONLY_RE`、`truncateForTrace`
//  与 `mapTaorStopReasonToTermination` 已外迁 `./taor/helpers`，spec §42）
// （`TAORLoopDeps` 契约与工厂 `createTAORLoopDeps`、`TAORInput` / `TAORPhaseInfo` /
//  `TAORLoopConfig` / `TAORLoopResult` / `TAORPhaseCallback` 类型已外迁 `./taor/types`，
//  并由本文件顶部 re-export 保持公开面，spec §42）
// （`MemoryCheckpointStorage` 已外迁 `./taor/MemoryCheckpointStorage`，并由顶部
//  re-export 保持公开面，spec §42）
export class TAORLoop extends ReActLoop<TAORInput, unknown, TAORLoopResult> {
  private queryEngine: QueryEngine;
  private tokenBudget: TokenBudgetController;
  private stopHookManager: StopHookManager;
  /** TAORLoop 配置（与骨架 ReActLoopConfig 区分命名，避免字段冲突） */
  private taorConfig: Required<TAORLoopConfig>;
  private abortController: AbortController;
  private phaseCallbacks: TAORPhaseCallback;
  private turnCount: number = 0;
  private startTime: number = 0;
  /** P0-1（issue #1816）：上一次注入计量表的轮次（同轮重入不重复；run 级复位） */
  private _lastMeterTurn?: number;
  private stopped: boolean = false;
  private stopReason: StopHookReason = 'completed';
  /** B1（2026-09-04）：prompt 兜底路径（空壳 deps）告警已输出标志（每 run 一次） */
  private _promptFallbackWarned: boolean = false;
  /**
   * N-42 补正（2026-09-20）：run 级初始化是否已执行。
   * 抽出的原因：骨架的 **seeded 轮**（`ReActLoop.seedPendingToolCalls`）会跳过首轮 REASON，
   * 而 run 级初始化原先内联在 `reason()` 的 `turnCount === 0` 块中 ⇒ seeded 轮会缺失
   * `startTime`（致 `durationMs` 失真）/ `runId` / `start` trace / `verifier.reset()` /
   * 起始 phase 事件。故改由 `run()` 入口据本标志初始化。
   */
  private _runInitialized: boolean = false;
  /** A1（2026-09-04）：上次入账的 token 估算基线——只按增量入账，compact 后回落 */
  private _lastBudgetedTokens: number = 0;
  /**
   * 单轮**真实**输入量（provider `usage.prompt_tokens`），由 `_collectCallModel` 从 callModel
   * 的 chunk 中捕获（2026-09-26 修「预算量纲」的 batch 侧：此前用估算，实测与真实可差 6× 以上）。
   *
   * `0` = 本轮未拿到真实用量 ⇒ **不记账**（fail-open；与流式路径同口径，宁可少一道兜底也不误杀）。
   */
  private _lastRealPromptTokens: number = 0;
  /** A6（2026-09-04）：进行中的检查点落盘 Promise（finalize 同步触发，宿主退出可 await） */
  private _pendingCheckpointFlush: Promise<void> | null = null;
  /** 上一轮工具执行是否有错误/空结果 — 用于防止静默完成 */
  private _lastRoundHadToolErrors: boolean = false;
  /** 本次 run 的工具执行统计（方案 C：修正 RunLogger 硬编码全 0 的假数据） */
  private toolCallStats: Map<string, number> = new Map();
  /** U-10（2026-10-17）：单轮工具结果/产物统计（收益递减的“实际进展”维度） */
  private roundProgress = new RoundProgressTracker();
  private checkpointStorage: TAORCheckpointStorage;
  private lastCheckpointId: string | null = null;
  private currentPhase: TAORPhase = TAORPhase.THINK;
  private lastPrompt: string = '';
  private conversationSummary: string = '';
  private resumedFromCheckpoint: boolean = false;
  private resumedCheckpointId: string | null = null;
  private contextTracker: ContextTracker;
  // Phase 2 新增
  private loopDetector: LoopDetector;
  private errorRecovery: ErrorRecoveryManager;
  private circuitBreaker: CircuitBreaker;
  private runLogger: RunLogger;
  private lastRunLog?: Record<string, unknown>;
  /** 当前 run 的唯一 ID（trace 持久化关联） */
  private runId: string = '';
  // Phase 1: 路径安全守卫
  private pathGuard: PathGuard;
  // Phase 2: 文件IO循环检测
  private fileIOLoopDetector: FileIOLoopDetector;
  /** 2026-11-07：已就"同一目标重复读"提醒过模型的路径（每次 run 重置） */
  private ioWarnedTargets = new Set<string>();
  // Phase 3: 日预算管理（收益递减 + 优雅最后一调）
  private dailyBudget: DailyBudgetManager;
  // Phase 4: 验证器代理（制造者/检查者分离）
  private verifier: VerifierAgent;
  // Steering 队列已下沉到骨架（2026-09-01：ReActLoop.steeringQueue + onSteering）
  /** M4：本次 run 的消息历史（骨架化后由 reason/act 共享，替代 _runModern 局部变量） */
  private messages: ChatMessage[] = [];
  /** C1：max_output 翻倍后的有效输出上限（初始取 budgetConfig，上限 64k） */
  private _effectiveMaxOutputTokens: number | undefined;
  /** M4：本次 run 的依赖注入（每次 runCollect 传入） */
  private deps: TAORLoopDeps = createTAORLoopDeps({
    callModel: async function* () {
      /* 默认空实现（纯 prompt 路径由 reason 内重建） */
    },
    executeTools: async () => [],
    persistMessages: async () => {},
  });
  /** Phase 3: 待审批的 Inbox 项列表（保存到 checkpoint） */
  private _pendingInboxItems: Array<{
    itemId: string;
    source: 'permission' | 'pdca' | 'agent_question';
    toolCallId?: string;
    toolName?: string;
  }> = [];
  /** Phase 3: 从 checkpoint 恢复时已预审批的 tool call ID */
  private _preApprovedToolCalls: string[] = [];

  constructor(
    queryEngine: QueryEngine,
    config: TAORLoopConfig = {},
    phaseCallbacks: TAORPhaseCallback = {}
  ) {
    super({
      maxIterations:
        config.maxTurns ??
        (parseInt(configManager.env('MAX_TAOR_TURNS') || '') || 300),
      maxConsecutiveInvalidTurns: 0,
      // 可诊断性（2026-09-26）：预算相关日志需能对到会话
      sessionId: config.sessionId,
      // 下沉（2026-09-01）：steering 队列由骨架统一管理（构造 + queueSteering + onSteering）
      steeringMessages: config.steeringMessages ?? [],
    });
    this.queryEngine = queryEngine;
    this.taorConfig = {
      maxTurns:
        config.maxTurns ??
        (parseInt(configManager.env('MAX_TAOR_TURNS') || '') || 300),
      budgetConfig: config.budgetConfig || {},
      sessionId: config.sessionId || '',
      // P1-1 补线：空串表示"不归属角色"（写台账时按 falsy 省略）
      roleId: config.roleId || '',
      enableCheckpoint: config.enableCheckpoint !== false,
      checkpointInterval: config.checkpointInterval || 5,
      checkpointStorage:
        config.checkpointStorage || ckptLifecycle.createOwned(),
      enableVerifier: config.enableVerifier !== false,
      verifierConfig: config.verifierConfig ?? {},
      verifyStrategy: config.verifyStrategy ?? 'AND',
      verifierModel: config.verifierModel ?? null,
      enableAutoVerify: config.enableAutoVerify ?? false,
      autoVerifyMaxRetries: config.autoVerifyMaxRetries ?? 3,
      autoVerifyTimeoutMs: config.autoVerifyTimeoutMs ?? 15000,
      steeringMessages: config.steeringMessages ?? [],
    };
    const model = this.taorConfig.budgetConfig.modelName || 'default';
    // 2026-09-26 已修（与流式路径**同批**；两处口径缺一不可）：
    //  ① 量纲：`_observeRound` 现记 provider **真实** `prompt_tokens`（原用 `_estimateTokens`
    //     估算，实测可高估 6× ⇒ 92% 阈值必然误杀长任务）；
    //  ② 窗口：total 原取**价格表**（`getDefaultTokenBudget`，实测 200,000），与
    //     `UnifiedTokenTracker` 的 `resolveContextWindow`（实测 128,000）不一致 ⇒ 阈值线失准。
    // ⚠️ 若将来只回退其一：**只改窗口**会让阈值线从 184k 降到 118k，在估算未修时只会放大误杀。
    const defaultBudget = getDefaultTokenBudget(model);
    const windowTokens = resolveContextWindow(model).tokens;
    // 用户显式配置优先（`budgetConfig.maxTokens`）；否则取与 unified **同源**的真实窗口。
    const totalTokens =
      this.taorConfig.budgetConfig.maxTokens ||
      (Number.isFinite(windowTokens) && windowTokens > 0
        ? windowTokens
        : defaultBudget.total);
    this.tokenBudget = new TokenBudgetController(
      model,
      {
        total: totalTokens,
        remaining: totalTokens,
        maxOutputTokens: this.taorConfig.budgetConfig.maxOutputTokens,
      },
      totalTokens,
      undefined,
      estimateTokens
    );
    this.stopHookManager = new StopHookManager();
    this.abortController = new AbortController();
    this.phaseCallbacks = phaseCallbacks;
    this.checkpointStorage = this.taorConfig.checkpointStorage;
    // 默认使用 MemoryCheckpointStorage（FileCheckpointStorage 接口不兼容 TAORCheckpoint，后续迁移）
    this.contextTracker = new ContextTracker();
    // Phase 2: 初始化可插拔守卫
    this.loopDetector = createLoopDetector();
    this.errorRecovery = createErrorRecoveryManager();
    this.circuitBreaker = createCircuitBreaker();
    // Phase 1: 路径安全守卫
    // 2026-09-29：注入运行期注册表派生解析器 ⇒ 覆盖静态名单外的工具（含 MCP 动态工具）
    this.pathGuard = createPathGuard({
      resolvePathArgKeys: resolveToolParamNames,
    });
    // Phase 2: 文件IO循环检测
    this.fileIOLoopDetector = createFileIOLoopDetector();
    // Phase 3: 日预算管理
    this.dailyBudget = createDailyBudgetManager();
    // Phase 4: 验证器代理（默认启用，可通过 config.set verifier.enabled=false 关闭）
    this.verifier = createVerifierAgent({
      ...config.verifierConfig,
      enabled: config.enableVerifier !== false,
    });
    // Phase 2: 运行日志记录器（默认激活，确保长程任务日志落盘）
    this.runLogger = createRunLogger();
    // spec §42：注册逻辑外迁 `./taor/stopHooks`；仅注入两处只读宿主状态。
    registerDefaultStopHooks(this.stopHookManager, {
      getTurnCount: () => this.turnCount,
      getStartTime: () => this.startTime,
    });
  }
  /**
   * 13-P1-3（2026-10-05）：应用 **pattern 执行配方** → 验证器配置（供装配点调用）。
   *
   * 只改既有 `VerifierAgent` 的配置，不新建/替换运行时；不重置 `cycleCount`。
   */
  applyVerifierConfig(partial: Partial<VerifierAgentConfig>): void {
    this.verifier.configure(partial);
  }

  /** 2026-11-03：撤销 Pattern 配方（门控关闭时）⇒ 回到构造期验证器配置。 */
  resetVerifierConfig(): void {
    this.verifier.resetConfig();
  }

  registerStopHook(hook: StopHook): void {
    this.stopHookManager.registerHook(hook);
  }

  getTokenBudget(): TokenBudgetController {
    return this.tokenBudget;
  }

  getStopHookManager(): StopHookManager {
    return this.stopHookManager;
  }

  getTurnCount(): number {
    return this.turnCount;
  }

  // ═══════════════════════════════════════════════════════
  // M4：ReActLoop 骨架适配（方案 A 已拍板，2026-08-13）
  // 逻辑从 _runModern（旧 while 循环）拆解到骨架 hook；
  // _runModern 已于 2026-09-01 删除（死代码，骨架路径全覆盖）。
  // ═══════════════════════════════════════════════════════

  /** 静默完成检测标记：无工具 + 上轮错误时强制多跑一轮（对齐旧 continue 语义） */
  private _forceContinueRound = false;

  /** L3（2026-09-06）：回合质量重试计数（每类 ≤1 次防死循环，对齐 ReActToolLoop._incompleteRetries） */
  private readonly _incompleteRetries: {
    empty: number;
    planning: number;
  } = { empty: 0, planning: 0 };

  /** A 阶段一（2026-09-05）：当前 run 的检查点归属标记（chat 缺省；goal 由 PDL 快路径
   *   runCollect 随行 ctxKind 注入）。随 reason() 每轮对齐当前输入；reset() 归零。 */
  private _runKind: TAORCheckpointKind = 'chat';

  /** THINK：callModel 流式 + 组装 + fallback parser + 轮次检测 */
  protected async *reason(
    input: TAORInput,
    _context?: unknown
  ): AsyncGenerator<ReActEvent, ReasonResult<unknown>> {
    // 首次调用：初始化 run 级状态（对齐旧 run() 初始化段）
    // N-42 补正（2026-09-20）：初始化已抽出为 `_initRunState()` 并由 `run()` 入口调用
    // （seeded 轮会跳过本方法，若仍内联在此则 seeded 轮拿不到 startTime/runId/trace）。
    // 此处保留兜底：`reason()` 被直接调用（不经 run()）的路径仍能初始化。
    if (!this._runInitialized) {
      this._initRunState();
    }

    // A 阶段一（2026-09-05）：run 级 ctxKind → checkpoint kind 标记（chat 缺省）。
    // 每轮对齐而非仅首轮：共享 loop 上 chat/goal run 交错时归属始终等于当前输入；
    // 且 reason() 前的 auto-checkpoint（beforeReasoning）只在 turnCount>0 时触发，
    // 彼时本轮 kind 已由上轮 reason 写入，无窗口期。
    this._runKind = input.ctxKind ?? 'chat';

    // 每次 runCollect 注入 messages/deps
    if (input.messages && input.deps) {
      this.messages = input.messages;
      this.deps = input.deps;
    } else if (input.prompt) {
      // B1（2026-09-04）：prompt 兜底路径使用空壳 deps（工具无法真实执行）——
      // 正常调用方应传 messages+deps；残留调用点一次性告警便于发现空转
      if (!this._promptFallbackWarned) {
        this._promptFallbackWarned = true;
        logger.warn(
          'TAOR reason: 走 prompt 兜底路径（空壳 deps）——调用方应改传 messages+deps',
          {
            sessionId: this.taorConfig.sessionId,
          }
        );
      }
      this.messages = [{ role: 'user', content: input.prompt }];
      this.deps = createTAORLoopDeps({
        callModel: async function* () {
          /* queryEngine 兜底 */
        },
        executeTools: async () => [],
        persistMessages: async () => {},
      });
    }

    // 中止/停止/超限保护
    if (this.stopped || this.abortController.signal.aborted) {
      return {
        text: '',
        toolCalls: [],
        finishReason: 'stop',
        context: undefined,
      };
    }
    if (this.isTurnLimitReached()) {
      this.stopped = true;
      return {
        text: '',
        toolCalls: [],
        finishReason: 'stop',
        context: undefined,
      };
    }

    this.turnCount++;
    this.currentPhase = TAORPhase.THINK;
    this.emitPhase(TAORPhase.THINK, this.turnCount, 'Sending to LLM');
    if (this.shouldStop()) {
      return {
        text: '',
        toolCalls: [],
        finishReason: 'stop',
        context: undefined,
      };
    }

    // callModel 流式调用（增量 yield reasoning_delta）+ 错误恢复
    let response: Record<string, unknown>;
    try {
      response = yield* this._collectCallModel();
    } catch (error) {
      await handleError(error, {
        module: 'query:taorLoop',
        action: 'reason_callModel',
        context: {
          turnCount: this.turnCount,
          sessionId: this.taorConfig.sessionId,
        },
      });
      const recovery = this.errorRecovery.assess(error as Error, {
        turnCount: this.turnCount,
        tokenUsage: this.tokenBudget.getCurrentBudgetState().currentTokens,
      });
      if (recovery.action === 'abort') {
        this.stopReason = 'error';
        this.stopped = true;
        return {
          text: '',
          toolCalls: [],
          finishReason: 'error',
          context: undefined,
        };
      }
      if (recovery.action === 'compact_and_retry') {
        logger.info('Context overflow detected, compacting before retry', {
          sessionId: this.taorConfig.sessionId,
          turnCount: this.turnCount,
        });
        if (this.taorConfig.sessionId) {
          await this.queryEngine.compactIfNeeded(this.taorConfig.sessionId);
        }
        if (recovery.message) {
          this.messages.push({ role: 'user', content: recovery.message });
        }
      } else if (recovery.action === 'retry' && recovery.message) {
        this.messages.push({ role: 'user', content: recovery.message });
      }
      // C1：非法工具参数 → JSON 自纠错（注入修正提示重试）
      else if (
        recovery.action === 'retry_with_correction' &&
        recovery.message
      ) {
        this.messages.push({ role: 'user', content: recovery.message });
      }
      // C1：max_output → 单次翻倍输出上限（上限 64k，对齐 PilotDeck OUTPUT_TOKEN_RETRY_CEILING）
      else if (recovery.action === 'retry_higher_output') {
        this._effectiveMaxOutputTokens = nextDoubledOutputCap(
          this._effectiveMaxOutputTokens,
          this.taorConfig.budgetConfig.maxOutputTokens
        );
        if (recovery.message) {
          this.messages.push({ role: 'user', content: recovery.message });
        }
      }
      // C1：prompt 超长 → 截头重试（复用 A1 投影器的 tool 对安全截断）
      else if (recovery.action === 'truncate_head_and_retry') {
        this.messages = truncateMessagesHead(this.messages);
        if (recovery.message) {
          this.messages.push({ role: 'user', content: recovery.message });
        }
      }
      // 重试一次（对齐旧 continue → 下一轮再调 LLM 的语义，此处当轮重试一次）
      try {
        response = yield* this._collectCallModel();
      } catch (e2) {
        this.stopReason = 'error';
        this.stopped = true;
        return {
          text: '',
          toolCalls: [],
          finishReason: 'error',
          context: undefined,
        };
      }
    }

    // 追加 assistant 消息
    const assistantMsg: ChatMessage = {
      role: 'assistant',
      content: (response.content as string) ?? '',
      tool_calls:
        (response.tool_calls as ChatMessage['tool_calls']) ?? undefined,
    };
    this.messages.push(assistantMsg);

    // fallback parser（XML 格式工具调用解析）
    const toolCalls = response.tool_calls as
      | Array<{ id: string; name: string; arguments: Record<string, unknown> }>
      | undefined;
    let fallbackToolCalls:
      | Array<{ id: string; name: string; arguments: Record<string, unknown> }>
      | undefined;
    if (!toolCalls || toolCalls.length === 0) {
      const content = (response.content as string) ?? '';
      // S5 期 4：解析器实现留 app，经 AI 运行时端口取用（未注册 ⇒ fail-closed）
      const parsed = getAiRuntimePort().parseFallbackText(content);
      if (parsed.toolCalls && parsed.toolCalls.length > 0) {
        fallbackToolCalls = parsed.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments:
            typeof tc.arguments === 'string'
              ? (JSON.parse(tc.arguments) as Record<string, unknown>)
              : (tc.arguments as Record<string, unknown>),
        }));
        const cleanContent = parsed.content ?? '';
        if (cleanContent !== content) {
          this.messages[this.messages.length - 1] = {
            role: 'assistant',
            content: cleanContent,
            tool_calls:
              fallbackToolCalls as unknown as ChatMessage['tool_calls'],
          };
        }
        logger.info('Fallback parser 提取到工具调用', {
          sessionId: this.taorConfig.sessionId,
          turnCount: this.turnCount,
          toolCount: fallbackToolCalls.length,
          toolNames: fallbackToolCalls.map((t) => t.name),
        });
      }
    }
    const effectiveToolCalls = toolCalls ?? fallbackToolCalls;

    // 轮次检测（原 OBSERVE 拆到 reason 内：与 toolCalls 判定同处）
    this.loopDetector.recordTurn((effectiveToolCalls?.length ?? 0) > 0);
    const noToolCallResult = this.loopDetector.detectNoToolCallLoop();
    if (noToolCallResult.stuck && noToolCallResult.level === 'critical') {
      logger.warn('no_tool_call 死循环检测触发', {
        message: noToolCallResult.message,
      });
      this.stopReason = 'no_tool_call'; // P0-3：原 `aborted`，与用户/任务中止混同
      this.stopped = true;
      return {
        text: '',
        toolCalls: [],
        finishReason: 'stop',
        context: undefined,
      };
    }

    // 静默完成检测（对齐旧 L1152-1166）：无工具 + 上轮错误 → 注入提醒并强制多跑一轮
    if (!effectiveToolCalls?.length) {
      if (this._lastRoundHadToolErrors && this.turnCount > 1) {
        logger.warn('TAOR: 工具错误后 LLM 尝试静默结束，注入提醒', {
          sessionId: this.taorConfig.sessionId,
          turnCount: this.turnCount,
        });
        this.messages.push({
          role: 'user',
          content:
            '[系统提示] 上一轮工具调用返回了错误或空结果。不要直接结束对话：先在本轮内自行改道（换工具/路径/参数/方案）继续；仅当改道仍无法继续或需用户授权/补充信息时，才向用户说明具体问题。',
        });
        this._lastRoundHadToolErrors = false;
        this._forceContinueRound = true;
        await this._observeRound();
        return {
          text: '',
          toolCalls: [],
          finishReason: 'stop',
          context: undefined,
        };
      }
    }

    if (effectiveToolCalls?.length) {
      return {
        text: (response.content as string) ?? '',
        toolCalls: (effectiveToolCalls ?? []).map((tc) => ({
          id: tc.id,
          name: tc.name,
          input: tc.arguments ?? {},
        })),
        finishReason: 'tool_calls',
        context: undefined,
      };
    }
    // 无工具：OBSERVE 收尾（budget/persist）后结束（对齐旧 while 公共尾部，单轮也执行）
    await this._observeRound();
    return {
      text: (response.content as string) ?? '',
      toolCalls: [],
      finishReason: 'stop',
      context: undefined,
    };
  }

  /** ACT：三守卫 + batch 执行 + 结果处理 + verify（对齐旧 ACT 分支） */
  protected async *act(
    calls: ToolCallEntry[]
  ): AsyncGenerator<ReActEvent, ActResult> {
    this.currentPhase = TAORPhase.ACT;
    this.emitPhase(TAORPhase.ACT, this.turnCount, 'Executing tools');

    // 三守卫（拦截时统一收尾：落盘 assistant 生成 tool_call 事件 + 补发 tool/canceled 终态）
    // B14（2026-10-07，`runtime-ast-guardrail-assessment.md` §3）：PathGuard 改**按调用跳过**
    //（对齐 `ReActToolLoop.act()`）；循环检测 critical / 文件 IO 仍整批终止（有意语义）。
    const blocked: Array<{ id: string; name: string; reason: string }> = [];
    for (const tc of calls) {
      const loopResult = this.loopDetector.detect(tc.name, tc.input);
      if (loopResult.stuck && loopResult.level === 'critical') {
        logger.warn('Loop detected in TAORLoop: critical', {
          toolName: tc.name,
          message: loopResult.message,
        });
        blocked.push({
          id: tc.id,
          name: tc.name,
          reason: `循环检测拦截: ${loopResult.message}`,
        });
      }
    }
    const pathBlockedById = new Map<string, string>(); // id → 原因；**仅跳过该调用**
    for (const tc of calls) {
      const pathCheck = this.pathGuard.checkToolCall(tc.name, tc.input);
      if (!pathCheck.allowed) {
        logger.warn('PathGuard 拦截工具调用', {
          tool: tc.name,
          path: tc.input,
          reason: pathCheck.reason,
        });
        pathBlockedById.set(
          tc.id,
          `路径被安全护栏拦截（本次调用未执行）：${pathCheck.reason ?? '未知原因'}`
        );
      }
    }
    // 文件 IO 循环检测（2026-11-07 外移 `taor/helpers`，守住 R04-001 行数基线）：
    // `blocked` ⇒ 整批终止（原口径）；`warnings` ⇒ 就地 steer 模型收敛（此前 never surfaced）。
    const ioGuard = guardFileIoAccesses(
      calls,
      this.fileIOLoopDetector,
      this.ioWarnedTargets
    );
    blocked.push(...ioGuard.blocked);
    for (const warning of ioGuard.warnings) {
      this.injectSteering(warning, 'other');
    }
    if (blocked.length > 0) {
      this.stopReason = 'io_loop'; // P0-3：文件 IO 守卫命中（原 `aborted`）
      this.stopped = true;
      await this._emitCanceledForBlocked(blocked);
      return { results: [], allSucceeded: false, anyAborted: false };
    }

    // 2026-11-09：先落盘声明再执行工具（工具结果由事件通道实时落盘；否则历史里「结果先于
    // 声明」会被回放当无主结果剥离）。已落盘者由 deps 指纹跳过（含种子轮声明）。
    try {
      await this.deps.persistMessages(
        this.messages,
        this.abortController.signal
      );
    } catch (e) {
      await handleError(e, {
        module: 'query:taorLoop',
        action: 'persist_pre_act',
        context: { sessionId: this.taorConfig.sessionId },
      });
    }

    // trace tool enter
    const toolStartTs = Date.now();
    for (const tc of calls) {
      void this.runLogger.recordTrace({
        type: 'tool',
        runId: this.runId,
        sessionId: this.taorConfig.sessionId,
        ts: new Date().toISOString(),
        turn: this.turnCount,
        name: tc.name,
        argsHead: truncateForTrace(tc.input),
        status: 'enter',
      });
    }

    // batch executeTools（保留 batch 语义，不逐工具；**仅**执行未被 PathGuard 跳过的调用）
    const executableCalls = calls.filter((tc) => !pathBlockedById.has(tc.id));
    // `RawToolResult` 已含 toolCallId/toolName/result/error/failureKind/metadata，
    // 直接复用契约（P1-C：metadata 透传给工具消息，不再本地重复声明）。
    let executedResults: RawToolResult[];
    try {
      executedResults = await this.deps.executeTools(
        executableCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.input,
        })),
        this.abortController.signal
      );
    } catch (execErr) {
      await handleError(execErr, {
        module: 'query:taorLoop',
        action: 'executeTools_batch',
        context: {
          sessionId: this.taorConfig.sessionId,
          turnCount: this.turnCount,
          toolCount: executableCalls.length,
        },
      });
      executedResults = executableCalls.map((tc) => ({
        toolCallId: tc.id,
        toolName: tc.name,
        error: `工具执行异常: ${
          execErr instanceof Error
            ? execErr.message.slice(0, 300)
            : String(execErr).slice(0, 300)
        }`,
      }));
      this.messages.push({
        role: 'user',
        // B2-3（2026-09-23）：文案取自 `GOAL_TEMPLATES.tool_execution_errors`（`{{count}}` 占位）；
        // B3-2/CC-06：`[SYSTEM] ` 是**注入通道标记**（协议，非文案）⇒ 由片段类型拼装（§5.3.1 #2/#4）。
        content: renderFragment(
          createFragment({
            kind: 'system',
            text: renderGoalTemplate('tool_execution_errors', {
              count: executableCalls.length,
            }),
          })
        ),
        [FRAGMENT_KIND_FIELD]: 'system',
      } as ChatMessage);
    }

    // B14（2026-10-07）：被跳过的调用**原位回填失败结果**（PAIR-FILL）——
    // LRO-D5：跳过项标 `safety_blocked`，`failureKind` 一路透传到 ActResult。
    const rawResults = fillSkippedResults(
      calls,
      executedResults,
      pathBlockedById
    );

    // trace ok/error + 工具统计
    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      const r = rawResults[i];
      this.roundProgress.record(tc.name, !!r?.error, this.toolCallStats);
      void this.runLogger.recordTrace({
        type: 'tool',
        runId: this.runId,
        sessionId: this.taorConfig.sessionId,
        ts: new Date().toISOString(),
        turn: this.turnCount,
        name: tc.name,
        status: r?.error ? 'error' : 'ok',
        durationMs: Date.now() - toolStartTs,
        resultHead: r ? truncateForTrace(r.result ?? r) : undefined,
        error: r?.error ? String(r.error).slice(0, 500) : undefined,
      });
    }

    // 2026-10-31 体积闸：超单条/单轮预算的结果落盘 + 上下文留预览（详见 taor/toolResultBudget.ts）
    await shrinkOversizedRawResults(rawResults, calls);

    // Loop 检测记录结果 + 工具结果消息追加
    let roundHadErrors = false;
    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      const r = rawResults[i];
      if (r) {
        this.loopDetector.recordToolCallOutcome(
          tc.name,
          tc.input,
          r.result ?? r,
          r.error
        );
      }
      const hasError = !r || r.error;
      const isEmpty =
        r && !r.error && (r.result === null || r.result === undefined);
      if (hasError || isEmpty) roundHadErrors = true;
      // 2026-12-01：失败归因随消息携带（见 `taor/toolMessages.ts` 头注）
      this.messages.push(
        buildTaorToolMessage(tc.id, tc.name, r) as unknown as ChatMessage
      );
    }
    this._lastRoundHadToolErrors = roundHadErrors;

    // 全局断路器记录
    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      const r = rawResults[i];
      if (r && !r.error) {
        const argsHash =
          String(tc.name) + ':' + JSON.stringify(tc.input).slice(0, 500);
        const resultHash = JSON.stringify(r.result ?? r).slice(0, 500);
        const breakerResult = this.circuitBreaker.recordSameCallResult(
          tc.name,
          argsHash,
          resultHash
        );
        if (breakerResult.break) {
          logger.warn('全局断路器触发', {
            tool: tc.name,
            reason: breakerResult.reason,
          });
          this.stopReason = 'aborted';
          this.stopped = true;
          return { results: [], allSucceeded: false, anyAborted: false };
        }
      }
    }

    // Auto-verify + VerifierAgent（对齐旧 L1030-1151；失败注入消息后骨架自动回 reason，对齐 continue）
    let toolVerifyPassed = true;
    if (this.taorConfig.enableAutoVerify) {
      try {
        const { verifyProject } = await import('./verifyProject.js');
        const verifyPromise = verifyProject();
        const verifyResult = await Promise.race([
          verifyPromise,
          new Promise<string>((_, reject) =>
            setTimeout(
              () => reject(new Error('verify_timeout')),
              this.taorConfig.autoVerifyTimeoutMs
            )
          ),
        ]).catch((err) => {
          logger.warn('Auto-verify skipped', { reason: err.message });
          return 'SKIPPED';
        });
        if (verifyResult !== 'SKIPPED' && typeof verifyResult === 'string') {
          toolVerifyPassed =
            verifyResult.includes('✅') && !verifyResult.includes('❌');
          logger.info('Auto-verify result', {
            passed: toolVerifyPassed,
            phases: this.taorConfig.verifyStrategy,
          });
        }
      } catch (verifyErr) {
        logger.warn('Auto-verify failed', { error: String(verifyErr) });
        toolVerifyPassed = true;
      }
    }

    if (this.taorConfig.verifyStrategy === 'AND') {
      if (!toolVerifyPassed) {
        logger.warn(
          'VerifyStrategy=AND: tool verify failed, skipping VerifierAgent'
        );
        this.messages.push({
          role: 'user',
          content: renderFragment(
            createFragment({
              kind: 'system',
              text: '自动验证未通过（编译/测试失败），请修复后重新执行。',
            })
          ),
          [FRAGMENT_KIND_FIELD]: 'system',
        } as ChatMessage);
      }
    } else if (
      this.taorConfig.verifyStrategy === 'TOOL_FIRST' &&
      toolVerifyPassed
    ) {
      // Tool verify 通过，跳过 VerifierAgent（原 continue L1084）
    } else if (this.verifier) {
      const verificationInput = {
        messages: this.messages.map((m) => ({
          role: m.role,
          content:
            typeof m.content === 'string'
              ? m.content
              : JSON.stringify(m.content),
          tool_calls: m.tool_calls,
          tool_call_id: m.tool_call_id,
        })),
        toolResults: calls.map((tc, i) => ({
          toolName: tc.name,
          toolCallId: tc.id,
          result: rawResults[i]?.result,
          error: rawResults[i]?.error,
        })),
        turnCount: this.turnCount,
        sessionId: this.taorConfig.sessionId,
      };
      const verification = await this.verifier.verify(
        verificationInput,
        this.abortController.signal
      );
      if (!verification.passed) {
        if (verification.verdict === 'ESCALATE') {
          logger.warn('验证器升级：无法确定修改正确性', {
            sessionId: this.taorConfig.sessionId,
            feedback: verification.feedback,
            cycleCount: this.verifier.getCycleCount(),
          });
          this.stopReason = 'verifier_escalate';
          this.stopped = true;
          return { results: [], allSucceeded: false, anyAborted: false };
        }
        if (verification.verdict === 'REJECT') {
          logger.warn('验证器拒绝：修改未通过审查', {
            sessionId: this.taorConfig.sessionId,
            feedback: verification.feedback,
            cycleCount: this.verifier.getCycleCount(),
          });
          if (verification.feedback) {
            this.messages.push({
              role: 'user',
              content: `[验证器反馈] ${verification.feedback}\n\n请根据以上反馈修复问题，然后重新执行验证。`,
            } as ChatMessage);
          }
        }
      } else {
        logger.debug('验证器通过', {
          sessionId: this.taorConfig.sessionId,
          confidence: verification.confidence,
        });
      }
    }

    // OBSERVE 收尾（工具轮完成后，对齐旧 while 公共尾部）
    await this._observeRound();
    const results = toToolResultEntries(calls, rawResults);
    // 阶段 A（N-28 修复）：成功 yield ⇒ 登记等待 + 标记让出本轮。
    // 骨架 `ReActLoop.run()` 见 `yielded` 即短路收尾（短路点在骨架，两条路径共用）。
    // 注：本路径（batch / 非流式）不写 turn/end 事件，故 yield 语义由
    // 「等待登记 + 本轮短路」表达；stream 路径另有 turn/end 的 yielded 标记。
    const yieldedEntry = registerYieldFromResults(
      results,
      this.taorConfig.sessionId
    );
    if (yieldedEntry) {
      logger.info('taorLoop:yielded', {
        sessionId: this.taorConfig.sessionId,
        toolCallId: yieldedEntry.toolCallId,
      });
    }
    return {
      results,
      allSucceeded: rawResults.every((r) => !r?.error),
      anyAborted: false,
      yielded: yieldedEntry !== null,
      awaitingApproval: hasAwaitingApproval(rawResults),
    };
  }

  /**
   * 守卫拦截统一收尾（B-2 对齐，2026-08-23）：落盘本轮 messages（生成 assistant/tool_call 事件），
   * 再为被拦截工具补发 tool/canceled 终态，保证事件流配对完整。
   *
   * TAOR 路径与 ReActToolLoop 不同：事件由 persistMessages 落盘时 convertMessage 批量生成，
   * 无实时事件通道。因此补发依赖 deps.appendStreamEvent（可选，未注入时仅记日志）。
   */
  private async _emitCanceledForBlocked(
    blocked: Array<{ id: string; name: string; reason: string }>
  ): Promise<void> {
    try {
      // 1. 落盘本轮 messages：assistant（含 tool_calls）落盘 → convertMessage 生成 assistant/tool_call 事件，
      //    保证后续 tool/canceled 可与 tool_call 配对（前端 buildLogEventsFromEvents 按 toolCallId 配对）。
      if (this.messages.length > 0) {
        await this.deps.persistMessages(
          this.messages,
          this.abortController.signal
        );
      }
      // 落盘为 fire-and-forget，显式 flush 确保 assistant/tool_call 事件先于补发写入
      await this.deps.flushPendingPersists?.();
      // 2. 补发 tool/canceled 终态
      const sessionId = this.taorConfig.sessionId;
      if (!sessionId || !this.deps.appendStreamEvent) {
        logger.info(
          'taorLoop: 守卫拦截，事件通道未注入，跳过 tool/canceled 补发',
          {
            sessionId,
            blocked: blocked.map((b) => b.id),
          }
        );
        return;
      }
      let seq = (await this.deps.getStreamTailSeq?.(sessionId)) ?? 0;
      for (const b of blocked) {
        seq += 1;
        await this.deps.appendStreamEvent(sessionId, {
          type: 'tool/canceled',
          seq,
          time: Date.now(),
          sessionId,
          data: {
            toolCallId: b.id,
            callSeq: 0,
            reason: `工具未执行（${b.reason}）`,
          },
        });
      }
      logger.info('taorLoop: 守卫拦截补发 tool/canceled', {
        sessionId,
        count: blocked.length,
        toolCallIds: blocked.map((b) => b.id),
      });
    } catch (e) {
      // 补发失败不阻断主流程（事件层已由前端兜底）
      await handleError(e, {
        module: 'query:taorLoop',
        action: 'emitCanceledForBlocked',
        context: {
          sessionId: this.taorConfig.sessionId,
          blockedCount: blocked.length,
        },
      }).catch(() => {});
    }
  }

  /** PRE-FLIGHT（每轮 reason 前；OBSERVE 收尾移至 act/reason 尾部，确保单轮也执行） */
  /** 下沉自骨架（2026-09-01）：steering 注入到 messages（骨架每轮 reason 前调用） */
  /**
   * 2026-12-25：step 边界消费持久化输入队列（非流式 TAOR 路径）。
   * 先落 admitted 事件并 flush，再交给 onSteering 注入。
   */
  protected override async collectDurableSteering(): Promise<SteeringEntry[]> {
    const read = this.deps.readSessionEvents;
    const readSid = this.taorConfig.sessionId;
    if (!read || !readSid) return [];
    try {
      const events = await read(readSid);
      const states = new Map<
        string,
        { status: string; text: string; source: string; createdAt: number }
      >();
      for (const ev of events) {
        if (ev.type !== 'context/steering') continue;
        const d = (ev.data ?? {}) as Record<string, unknown>;
        const inputId = typeof d.inputId === 'string' ? d.inputId : '';
        const status = typeof d.status === 'string' ? d.status : '';
        if (!inputId || !status) continue;
        const existing = states.get(inputId);
        if (status === 'queued' && !existing) {
          states.set(inputId, {
            status,
            text:
              typeof d.message === 'string'
                ? d.message
                : typeof d.text === 'string'
                  ? d.text
                  : '',
            source: typeof d.source === 'string' ? d.source : 'user',
            createdAt:
              typeof d.createdAt === 'number'
                ? d.createdAt
                : (ev.time ?? Date.now()),
          });
        } else if (
          existing &&
          existing.status === 'queued' &&
          (status === 'admitted' || status === 'canceled')
        ) {
          existing.status = status;
        }
      }
      const queued = [...states.entries()].filter(
        ([, item]) => item.status === 'queued'
      );
      if (queued.length === 0) return [];
      const admitted: SteeringEntry[] = [];
      for (const [inputId, item] of queued) {
        const result = await this.deps.appendStreamEvent?.(readSid, {
          type: 'context/steering',
          seq: 0,
          time: Date.now(),
          sessionId: readSid,
          data: {
            message: item.text,
            text: item.text,
            source: item.source,
            inputId,
            status: 'admitted',
            createdAt: item.createdAt,
          },
        });
        if (result && result.ok === false) continue;
        admitted.push({ text: item.text, source: item.source as never });
      }
      if (admitted.length > 0) {
        await this.deps.ensureDurabilityBarrier?.(readSid, 'before_next_step');
      }
      if (admitted.length > 0) {
        logger.info('taorLoop:durable_input_admitted', {
          sessionId: readSid,
          count: admitted.length,
        });
      }
      return admitted;
    } catch (err) {
      logger.warn('taorLoop:durable_input_consume_failed', {
        sessionId: readSid,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  protected override async onSteering(entries: SteeringEntry[]): Promise<void> {
    // 先落盘、再注入（§1.6）—— 落盘与注入同处 `injectTaorSteering`（外迁 `taor/helpers`）
    await injectTaorSteering(
      {
        messages: this.messages,
        appendStreamEvent: this.deps.appendStreamEvent,
        sessionId: this.taorConfig.sessionId,
      },
      entries
    );
    logger.info('taorLoop:steering_injected', {
      sessionId: this.taorConfig.sessionId,
      count: entries.length,
      turnCount: this.turnCount,
    });
  }

  protected override async beforeReasoning(): Promise<void> {
    if (this.taorConfig.enableCheckpoint && this.shouldSaveAutoCheckpoint()) {
      await this.saveCheckpoint('auto');
    }
    // 2026-10-31（用户裁定）：**预发送**体积闸 —— 达窗口 70% 先压缩再发，
    // 避免"先被 provider 400 拒绝、再 compact_and_retry"的被动恢复（单日 155 次）。
    await ensureContextWithinBudget({
      messages: this.messages,
      model: this.taorConfig.budgetConfig.modelName ?? '',
      sessionId: this.taorConfig.sessionId,
      compact: (sid) => this.queryEngine.compactIfNeeded(sid),
    });
    const budgetState = this.tokenBudget.getCurrentBudgetState();
    const breakerLimit = this.circuitBreaker.checkHardLimits(
      this.turnCount + 1,
      budgetState.currentTokens,
      budgetState.maxTokens
    );
    if (breakerLimit.break) {
      this.stopReason = breakerLimit.stopReason ?? 'circuit_breaker';
      this.stopped = true;
      return;
    }
    // R16（台账 L-14）：闸门改用进程共享的每日预算单例；`this.dailyBudget` 仅作 loop-local 的优雅最后一调 / 收益递减（其状态按循环计，不可跨会话共享）。
    if (!getDailyBudget().canExecute(this.taorConfig.sessionId)) {
      if (!this.dailyBudget.needsGraceCall()) {
        await handleTaorBudgetExhaustion({
          sessionId: this.taorConfig.sessionId,
          logContext: { turnCount: this.turnCount },
          saveCheckpoint: (t) => this.saveCheckpoint(t),
        });
        this.stopReason = 'budget_exhausted';
        this.stopped = true;
        return;
      }
      logger.warn('预算已耗尽，但允许完成当前工具调用（优雅最后一调）');
    }

    // P0-1（issue #1816）：每轮上下文计量表（只报数不给建议）—— 仅工具轮后、先落事件再注入
    if (this.turnCount > 0 && this._lastMeterTurn !== this.turnCount) {
      const meterBudget = this.tokenBudget.getCurrentBudgetState();
      const meterModel = this.taorConfig.budgetConfig.modelName ?? '';
      const injected = await injectTaorTurnMeter({
        messages: this.messages,
        appendStreamEvent: this.deps.appendStreamEvent,
        sessionId: this.taorConfig.sessionId,
        turn: this.turnCount,
        contextTokens:
          meterBudget.currentTokens > 0
            ? meterBudget.currentTokens
            : this._lastRealPromptTokens > 0
              ? this._lastRealPromptTokens
              : undefined,
        contextWindow:
          meterBudget.maxTokens > 0
            ? meterBudget.maxTokens
            : resolveContextWindow(meterModel).tokens,
        elapsedMs:
          this.startTime > 0
            ? Math.max(0, Date.now() - this.startTime)
            : undefined,
      });
      if (injected) this._lastMeterTurn = this.turnCount;
    }
  }

  /** OBSERVE 收尾：token 消耗 + 预算警告 + 断路器 + 收益递减 + 持久化（对齐旧 while 公共尾部） */
  private async _observeRound(): Promise<void> {
    if (this.messages.length === 0) return;
    // A1（2026-09-04）：增量记账——只对本轮新增 token 入账，替代"每轮全量 messages 入账"
    // 的超线性膨胀（O(turns×context)）。基线随 messages 同步更新。
    // 2026-09-26 修复（与 `createStreamBudget` 同源）：**对称记账** —— compact 替换 messages
    // 后估算回落时**退款**该差额，使 `spent` = **当前占用**而非累计增长。
    // 原口径"已压缩掉的 token 不再重复入账"虽避免了膨胀，但同时使累计量**单向**逼近
    // `UNIFIED_THRESHOLDS.CRITICAL`(0.92) ⇒ 长任务必然被 `budget_exhausted` 硬停
    // （实测流式路径 72/200 即触发），与 compaction"压缩后继续"的目的矛盾。
    // 2026-09-26 修复（与流式路径**同批**）：改为**用 provider 真实输入量**记账 ——
    // 原实现用 `_estimateTokens`（= `estimateMessagesTokens`），实测与真实值可差 6× 以上
    // （同一轮：真实 29,143 vs 估算 185,195），据此判 92% 阈值**必然误杀长任务**。
    // 无真实用量（`0`）⇒ **不记账**（fail-open）。窗口同批改为 `resolveContextWindow`（见构造处）。
    const chargedTokens = this._lastRealPromptTokens;
    if (chargedTokens > 0) {
      if (chargedTokens > this._lastBudgetedTokens) {
        this.tokenBudget.consumeTokens(
          chargedTokens - this._lastBudgetedTokens
        );
      } else if (chargedTokens < this._lastBudgetedTokens) {
        this.tokenBudget.releaseTokens(
          this._lastBudgetedTokens - chargedTokens
        );
      }
      this._lastBudgetedTokens = chargedTokens;
    }
    const currentBudgetState = this.tokenBudget.getCurrentBudgetState();
    if (
      currentBudgetState.status === TokenBudgetStatus.WARNING ||
      currentBudgetState.status === TokenBudgetStatus.CRITICAL
    ) {
      this.phaseCallbacks.onBudgetWarning?.(
        currentBudgetState.percentUsed || 0
      );
      if (this.taorConfig.sessionId && !this.abortController.signal.aborted) {
        await this.queryEngine.compactIfNeeded(this.taorConfig.sessionId);
      }
    }
    // A7（2026-09-04）：breaker 只统计硬失败（工具错误轮），success 语义修正——
    // 原 `!stopped || stopReason==='completed'` 在 observe 时 stopped 几乎恒 false → success 恒 true，
    // 熔断器永远统计不到失败。无进展/疲劳不进 breaker（LoopDetector/收益递减已有专门机制）。
    const hardFailureThisRound = this._lastRoundHadToolErrors;
    this.circuitBreaker.recordTurn({
      success: !hardFailureThisRound,
      error: hardFailureThisRound ? 'tool_error' : undefined,
      turnCount: this.turnCount,
      tokenUsage: currentBudgetState.currentTokens,
      maxTokens: currentBudgetState.maxTokens,
    });
    // 消息持久化（带重试 + 中断保护）**先于**下方两条终态早退（熔断/收益递减）：该轮工具确已执行 ⇒ 结果必须落盘；是否终止是另一件事。
    try {
      await this.deps.persistMessages(
        this.messages,
        this.abortController.signal
      );
    } catch (e) {
      await handleError(e, {
        module: 'query:taorLoop',
        action: 'persistMessages_first',
        context: {
          sessionId: this.taorConfig.sessionId,
          turnCount: this.turnCount,
        },
      });
      try {
        await this.deps.persistMessages(
          this.messages,
          this.abortController.signal
        );
      } catch (e2) {
        await handleError(e2, {
          module: 'query:taorLoop',
          action: 'persistMessages_retry',
          context: {
            sessionId: this.taorConfig.sessionId,
            turnCount: this.turnCount,
          },
        });
      }
    }
    if (this.circuitBreaker.shouldBreak().break) {
      this.stopReason = 'circuit_breaker';
      this.stopped = true;
      return;
    }
    const diminishingCheck = this.roundProgress.check(
      this.dailyBudget,
      currentBudgetState.currentTokens
    );
    if (diminishingCheck.diminishing) {
      logger.warn('收益递减，终止循环', { reason: diminishingCheck.reason });
      this.stopReason = 'diminishing_returns';
      this.stopped = true;
      return;
    }
  }

  /** 循环继续判定：未停止 + 未超限 + 有工具调用（或强制续跑轮） */
  protected shouldContinue(
    _input: TAORInput,
    result: ReasonResult<unknown>
  ): boolean {
    if (this._forceContinueRound) {
      this._forceContinueRound = false;
      return true;
    }
    if (this.stopped || this.isTurnLimitReached()) {
      // N-42 诊断：**有工具调用却被判"不继续"** ⇒ 该批工具永远不会执行（静默丢弃）。
      // 非流式路径的 seeded 轮（骨架跳过 REASON 直接 ACT 前亦经本判定）一旦命中此分支，
      // 外部表现为「tool_call 被 MessageProjector 占位成 [result truncated]、
      // `turns:1 completed`、工具从未执行」——原先无任何日志，故补 warn 便于定位。
      if (result.toolCalls.length > 0) {
        logger.warn('TAOR shouldContinue:有工具调用但被判不继续', {
          sessionId: this.taorConfig.sessionId,
          stopped: this.stopped,
          turnLimitReached: this.isTurnLimitReached(),
          turnCount: this.turnCount,
          maxTurns: this.taorConfig.maxTurns,
          toolCount: result.toolCalls.length,
          toolNames: result.toolCalls.map((tc) => tc.name),
        });
      }
      return false;
    }
    return result.toolCalls.length > 0;
  }

  /** L3（2026-09-06）：批次回合质量钩子——无工具轮输出可疑（空回复/纯计划）时注入重试指令，
   *  骨架 ReActLoop 再给一次机会（对齐 ReActToolLoop.onIncompleteTurn，每类 ≤1 次防死循环）。
   *  与 reason() 内 detectNoToolCallLoop（跨轮死循环检测，L836 起）互补：后者拦"多轮无工具空转"，
   *  本钩子拦"单轮收尾假推进"（空/纯计划文本冒充完成直接结束）。
   */
  protected override async onIncompleteTurn(
    result: ReasonResult<unknown>,
    _context?: unknown
  ): Promise<boolean> {
    // 已停/中止/超限（observe 熔断、diminishing、abort）→ 不重试，正常收尾
    if (this.stopped || this.abortController.signal.aborted) return false;
    if (this.isTurnLimitReached()) return false;
    if (result.toolCalls.length > 0) return false; // 有工具调用不属"不完整回合"（双保险）
    const text = (result.text ?? '').trim();
    const kind: 'empty' | 'planning' | null = !text
      ? 'empty'
      : TAOR_PLANNING_ONLY_RE.test(text)
        ? 'planning'
        : null;
    if (!kind) return false;
    if (this._incompleteRetries[kind] >= 1) return false; // 每类最多重试 1 次
    this._incompleteRetries[kind]++;
    this.messages.push({
      role: 'user',
      content: renderFragment(
        createFragment({
          kind: 'system',
          text:
            kind === 'empty'
              ? TAOR_EMPTY_RETRY_INSTRUCTION
              : TAOR_PLANNING_ONLY_RETRY_INSTRUCTION,
        })
      ),
      [FRAGMENT_KIND_FIELD]: 'system',
    } as ChatMessage);
    logger.info('taorLoop:incomplete_turn_retry', {
      sessionId: this.taorConfig.sessionId,
      turnCount: this.turnCount,
      kind,
      textPreview: text.slice(0, 80),
    });
    return true;
  }

  /** COMPLETED：收尾 + durable checkpoint + 返回结果 */
  protected finalize(): TAORLoopResult {
    const totalDuration = Date.now() - this.startTime;
    const finalBudget = this.tokenBudget.getCurrentBudgetState();

    this.currentPhase = TAORPhase.COMPLETED;
    this.emitPhase(TAORPhase.COMPLETED, this.turnCount, this.stopReason);
    void this.runLogger.recordTrace({
      type: 'loop',
      runId: this.runId,
      sessionId: this.taorConfig.sessionId,
      ts: new Date().toISOString(),
      event: 'end',
      status: this.stopReason,
      durationMs: totalDuration,
    });

    // Durable Resume: 收尾落盘检查点（A6：登记 Promise；宿主退出 flushCheckpoint 补 await）。
    // 2026-12-03：正常完成也落 phase=completed 标记，否则中途 act 检查点会被反复恢复。
    if (this.taorConfig.enableCheckpoint) {
      void this._queueCheckpointFlush();
    }

    // P1-1（批次4）：执行已注册的停止钩子（观测/清理面；reason 与 stopReason 同源）。
    runStopHooks(this.stopHookManager, {
      sessionId: this.taorConfig.sessionId,
      reason: this.stopReason,
      turnCount: this.turnCount,
      durationMs: totalDuration,
    });

    return {
      turnCount: this.turnCount,
      totalTokens: finalBudget.currentTokens,
      durationMs: totalDuration,
      stopReason: this.stopReason,
      resumed: this.resumedFromCheckpoint,
      checkpointId: this.lastCheckpointId ?? undefined,
    };
  }

  /** 流式收集 callModel 输出（增量 yield reasoning_delta，对齐旧 P0-C） */
  private async *_collectCallModel(): AsyncGenerator<
    ReActEvent,
    Record<string, unknown>
  > {
    const chunks: Array<Record<string, unknown>> = [];
    // 每轮重置：本轮若拿不到真实用量，就不应为预算记账（避免复用上一轮的值）
    this._lastRealPromptTokens = 0;
    // C1：输出上限（未翻倍时也不落回传输层 4096——大参数会被截断）
    const maxOutputTokens = resolveAgentMaxOutputTokens(
      this._effectiveMaxOutputTokens,
      this.taorConfig.budgetConfig.maxOutputTokens
    );
    for await (const chunk of this.deps.callModel(
      this.messages,
      this.abortController.signal,
      { maxOutputTokens }
    )) {
      chunks.push(chunk);
      // 2026-09-26（预算量纲修复·batch 侧）：捕获**真实**输入量。
      // 适配器把 `usage` 放在 `{type:'text'}` 块上，而**末块是 `{type:'done'}`（不带 usage）**
      // ⇒ 下面只 `...lastChunk` 时 usage 会被丢掉，这正是此前预算只能退回用估算的原因。
      const chunkUsage = (chunk as { usage?: { prompt_tokens?: number } })
        .usage;
      const promptTokens = chunkUsage?.prompt_tokens;
      if (
        typeof promptTokens === 'number' &&
        Number.isFinite(promptTokens) &&
        promptTokens > 0
      ) {
        this._lastRealPromptTokens = promptTokens;
      }
      if (typeof chunk?.content === 'string' && chunk.content) {
        yield { type: 'reasoning_delta', text: chunk.content };
      }
      this.deps.onStreamChunk?.(chunk);
    }
    const lastChunk = chunks[chunks.length - 1];
    return {
      content: chunks.map((c) => c.content ?? '').join(''),
      tool_calls: chunks
        .filter((c) => c.toolCall)
        .map((c) => c.toolCall) as Array<Record<string, unknown>>,
      ...lastChunk,
    };
  }

  /**
   * 获取最后一次运行日志（供 ChatManager/PDCA 查询）
   */
  getLastRunLog(): Record<string, unknown> | undefined {
    return this.lastRunLog;
  }

  /**
   * P0-1（2026-09-06）：最近一次 run 的最后一条 assistant 可见文本——供上层（PDL 步骤
   * 产出捕获/前驱注入）读取本步真实结论。倒序跳过空 content；无则返回空串。
   */
  getLastAssistantText(): string {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (
        m.role === 'assistant' &&
        typeof m.content === 'string' &&
        m.content.trim()
      ) {
        return m.content;
      }
    }
    return '';
  }

  /**
   * 检查是否应该自动保存检查点
   */
  private shouldSaveAutoCheckpoint(): boolean {
    return (
      this.turnCount > 0 &&
      this.turnCount % this.taorConfig.checkpointInterval === 0
    );
  }

  /**
   * 保存检查点
   * @param type 检查点类型
   * @returns 检查点ID
   */
  async saveCheckpoint(type: TAORCheckpoint['type']): Promise<string> {
    if (!this.taorConfig.enableCheckpoint) {
      logger.debug('Checkpoint is disabled');
      return '';
    }

    const checkpoint: TAORCheckpoint = {
      id: this.generateCheckpointId(),
      sessionId: this.taorConfig.sessionId,
      turnCount: this.turnCount,
      phase: this.currentPhase,
      budgetState: this.tokenBudget.getCurrentBudgetState(),
      conversationSummary: this.conversationSummary,
      lastPrompt: this.lastPrompt,
      createdAt: Date.now(),
      type,
      // A 阶段一（2026-09-05）：恢复归属标记——chat（普通对话）/ goal（PDL 目标运行）。
      // 读取侧宽容：历史存量缺省按 chat 处理（见 DBTAORCheckpointStorage.rowToCheckpoint）。
      kind: this._runKind,
      breakerState: this.circuitBreaker.getState(),
      loopDetectorState: this.loopDetector.getState(),
      errorRecoveryState: this.errorRecovery.serialize(),
      // Phase 3: 检查点扩展字段（F1：落盘真实未完成工具，此前恒为 undefined）
      pendingToolCalls: extractPendingToolCallsFromMessages(this.messages),
      messageCount: this.turnCount,
    };

    // Phase 3: 检查点关联的 Inbox 状态
    if (this._pendingInboxItems && this._pendingInboxItems.length > 0) {
      checkpoint.inboxState = {
        pendingInboxItems: this._pendingInboxItems.map((item) => ({
          itemId: item.itemId,
          source: item.source,
          status: 'pending' as const,
          toolCallId: item.toolCallId,
          toolName: item.toolName,
        })),
      };
    }

    const id = await this.checkpointStorage.save(checkpoint);
    this.lastCheckpointId = id;
    logger.info('Checkpoint saved', { id, turn: this.turnCount, type });
    this.phaseCallbacks.onCheckpointSaved?.(checkpoint);
    return id;
  }

  /**
   * 生成检查点ID
   */
  private generateCheckpointId(): string {
    return `taor_${this.taorConfig.sessionId}_${Date.now()}_${randomIdSuffix(9)}`;
  }

  /**
   * 从检查点恢复
   * @param checkpointId 检查点ID，如果不提供则查找最新的检查点
   * @returns 是否恢复成功
   */
  async resumeFromCheckpoint(checkpointId?: string): Promise<boolean> {
    let checkpoint: TAORCheckpoint | null;
    if (checkpointId) {
      checkpoint = await this.checkpointStorage.load(checkpointId);
    } else {
      const checkpoints = await this.checkpointStorage.findBySessionId(
        this.taorConfig.sessionId
      );
      checkpoint = checkpoints?.[0] || null;
    }

    if (!checkpoint) {
      logger.warning('No checkpoint found for resume', {
        sessionId: this.taorConfig.sessionId,
      });
      return false;
    }
    // 恢复状态
    this.turnCount = checkpoint.turnCount;
    this.currentPhase = checkpoint.phase;
    this.lastPrompt = checkpoint.lastPrompt;
    this.conversationSummary = checkpoint.conversationSummary;
    this.resumedFromCheckpoint = true;
    this.resumedCheckpointId = checkpoint.id;
    this.stopped = false; // B3：恢复⇒清除 stopped，否则唤起轮 seeded ACT 被 shouldContinue 短路
    // 恢复 Token 预算状态（向后兼容：旧 checkpoint 可能无 currentTokens 字段）
    const currentTokens = checkpoint.budgetState.currentTokens ?? 0;
    // 恢复=新 run 边界：递减连续性不得跨挂起边界残留（否则恢复首轮被误判递减 ⇒
    // 该分支 return 先于 persistMessages，工具已执行却不落盘）。基线与 _observeRound 同源
    // （当前累计 tokens）；跨重启恢复=新实例（计数 0）⇒ 本修复为对其对齐，不受开关门控。
    this.dailyBudget.resetDiminishingReturns(currentTokens);
    const actualRemaining = Math.max(
      0,
      checkpoint.budgetState.maxTokens - currentTokens
    );
    this.tokenBudget = new TokenBudgetController(
      checkpoint.budgetState.modelName,
      {
        total: checkpoint.budgetState.maxTokens,
        remaining: actualRemaining,
        maxOutputTokens: checkpoint.budgetState.maxOutputTokens,
      },
      checkpoint.budgetState.maxTokens,
      undefined,
      estimateTokens
    );

    // 恢复断路器状态
    if (checkpoint.breakerState) {
      this.circuitBreaker.restoreState(
        checkpoint.breakerState as ReturnType<
          typeof this.circuitBreaker.getState
        >
      );
    }
    // 恢复循环检测器状态
    if (checkpoint.loopDetectorState) {
      this.loopDetector.restoreState(checkpoint.loopDetectorState);
    }
    // 恢复错误恢复管理器状态
    if (checkpoint.errorRecoveryState) {
      this.errorRecovery.restore(
        checkpoint.errorRecoveryState as Parameters<
          typeof this.errorRecovery.restore
        >[0]
      );
    }

    // Phase 3: 恢复 Inbox 联动状态 — 检查已审批的项
    if (
      checkpoint.inboxState &&
      checkpoint.inboxState.pendingInboxItems.length > 0
    ) {
      try {
        const { inboxManager } =
          await import('@openliri/service/runtime/InboxManager');
        const approvedToolCalls: string[] = [];
        for (const item of checkpoint.inboxState.pendingInboxItems) {
          const current = await inboxManager.get(item.itemId);
          if (
            current &&
            current.status === 'replied' &&
            current.reply === 'approve'
          ) {
            logger.info('Resumed with pre-approved inbox item', {
              itemId: item.itemId,
              toolName: item.toolName,
            });
            if (item.toolCallId) {
              approvedToolCalls.push(item.toolCallId);
            }
          }
        }
        if (approvedToolCalls.length > 0) {
          this._preApprovedToolCalls = approvedToolCalls;
        }
      } catch (inboxErr) {
        logger.warn('Failed to check inbox status during resume', {
          error: String(inboxErr),
        });
      }
    }

    logger.info('Resumed from checkpoint', {
      checkpointId: checkpoint.id,
      turnCount: this.turnCount,
      phase: this.currentPhase,
    });

    this.phaseCallbacks.onResumed?.(checkpoint);
    return true;
  }

  /**
   * 获取最后保存的检查点ID
   */
  getLastCheckpointId(): string | null {
    return this.lastCheckpointId;
  }

  /**
   * 检查是否从检查点恢复
   */
  isResumed(): boolean {
    return this.resumedFromCheckpoint;
  }

  /**
   * 设置对话历史摘要
   */
  setConversationSummary(summary: string): void {
    this.conversationSummary = summary;
  }

  /**
   * 获取对话历史摘要
   */
  getConversationSummary(): string {
    return this.conversationSummary;
  }

  /**
   * 删除指定检查点
   */
  async deleteCheckpoint(checkpointId: string): Promise<boolean> {
    return this.checkpointStorage.delete(checkpointId);
  }

  /**
   * 清理过期检查点
   * @param hoursToKeep 保留多少小时内的检查点
   */
  async cleanupExpiredCheckpoints(hoursToKeep: number = 24): Promise<number> {
    const expireTime = Date.now() - hoursToKeep * 60 * 60 * 1000;
    const count = await this.checkpointStorage.cleanup(expireTime);
    logger.info('Cleaned up expired checkpoints', { count });
    return count;
  }

  /**
   * 获取会话的所有检查点
   */
  async getCheckpointsForSession(): Promise<TAORCheckpoint[] | null> {
    return this.checkpointStorage.findBySessionId(this.taorConfig.sessionId);
  }

  /**
   * N-42（2026-09-20）：run 入口先注入 `messages`/`deps`/`_runKind`。
   *
   * 背景：原实现只在 `reason()` 内注入（其注释"每次 runCollect 注入 messages/deps"）。
   * 一旦走骨架的 **seeded ACT**（跳过首轮 REASON —— 非流式路径把首个响应的 tool_calls
   * 交给本循环作首轮 ACT 时使用），`act()` 拿到的就是**初始/上一轮的 deps**
   * （构造期空壳 `executeTools: async () => []`）⇒ 工具被**静默跳过**：无执行日志、
   * 无报错、返回空结果，外部表现为「tool_call 被 MessageProjector 占位、turns:1 completed」。
   * 故把注入前移到 run() 入口；`reason()` 内保留同逻辑（幂等，重复赋值无副作用）。
   */
  override async *run(
    input: TAORInput
  ): AsyncGenerator<ReActEvent, TAORLoopResult> {
    this._runKind = input.ctxKind ?? 'chat';
    if (input.messages && input.deps) {
      this.messages = input.messages;
      this.deps = input.deps;
    }
    // N-42 补正（2026-09-20）：run 级初始化**在入口执行**——seeded 轮会跳过首轮 REASON，
    // 不能依赖 `reason()` 内的 `turnCount === 0` 块（否则 startTime/runId/trace 缺失）。
    if (!this._runInitialized) {
      this._initRunState();
    }
    try {
      return yield* super.run(input);
    } finally {
      recordTaorLoopRun(
        this.taorConfig.sessionId,
        this.startTime,
        this.getTerminationReason(),
        this.taorConfig.roleId
      );
    }
  }
  /**
   * run 级状态初始化（N-42 补正：从 `reason()` 首轮块抽出，改由 `run()` 入口调用）。
   *
   * 抽出原因：骨架的 **seeded 轮**（跳过首轮 REASON）下，初始化若仍留在 `reason()` 内，
   * seeded 轮将缺失 `startTime`（⇒ `durationMs` 失真）、`runId`（trace 归属错乱）、
   * `start` trace、`verifier.reset()` 与起始 phase 事件。
   *
   * 幂等：由 `_runInitialized` 守卫，`reset()` 会复位该标志。
   */
  private _initRunState(): void {
    this._runInitialized = true;
    this.startTime = Date.now();
    this._lastMeterTurn = undefined;
    this.stopped = false;
    this.stopReason = 'completed';
    this._promptFallbackWarned = false;
    this.runId = RunLogger.generateRunId(this.taorConfig.sessionId);
    void this.runLogger.recordTrace({
      type: 'loop',
      runId: this.runId,
      sessionId: this.taorConfig.sessionId,
      ts: new Date().toISOString(),
      event: 'start',
    });
    if (this.verifier) {
      const modelFn = this.taorConfig.verifierModel ?? null;
      if (modelFn) {
        this.verifier.setCallModel(
          modelFn as (
            messages: Array<{ role: string; content: string }>,
            signal: AbortSignal
          ) => AsyncGenerator<{ content?: string }>
        );
      }
    }
    this.verifier.reset();
    logger.info('TAOR loop started', {
      sessionId: this.taorConfig.sessionId,
    });
    this.emitPhase(TAORPhase.THINK, 0, 'Initial message received');
  }

  /** E1①（方案甲）：补 terminationReason；P5：自建检查点库在收尾即关（注入的不动） */
  override async runCollect(input: TAORInput): Promise<TAORLoopResult> {
    const result = await super
      .runCollect(input)
      .finally(() => ckptLifecycle.closeOwned(this.checkpointStorage));
    return {
      ...result,
      terminationReason: this.getTerminationReason(),
    };
  }

  /** A2（2026-09-05）：TAOR stopReason → 统一终止原因（A 档：委托纯映射函数，
   *  显式收口 loop_detected/timeout，杜绝未知原因被折叠成 completed 的误判） */
  override getTerminationReason(): TerminationReason {
    return mapTaorStopReasonToTermination(this.stopReason, this.state.phase);
  }

  /** A2：预算耗尽终止由 stopReason 判别（供骨架钩子） */
  protected override isBudgetExhaustedReason(): boolean {
    return this.stopReason === 'budget_exhausted';
  }

  /** A 档（2026-09-05，复查收口）：循环检测终止由 stopReason 判别——与骨架/
   *  ReActToolLoop 对齐；防止未来出现 loop_detected 生产者时被映射为 completed */
  protected override isLoopDetectedReason(): boolean {
    // stopReason 类型为 StopHookReason（不含 loop_detected），运行时值域可能扩展——
    // 用字符串比较避免 TS 无交集告警，语义与骨架一致。
    return (this.stopReason as string) === 'loop_detected';
  }

  /**
   * L3（2026-09-17）：maxTurns 单一判定——达到上限（含）即停止。
   * 原 4 个判定点 :700/:1433/:1448 用 >=、:1864 用 >，边界相差 1 轮；
   * 统一收敛为 >= 语义（允许执行 maxTurns 轮，第 maxTurns+1 轮前停止）。
   */
  private isTurnLimitReached(): boolean {
    return this.turnCount >= this.taorConfig.maxTurns;
  }

  private shouldStop(): boolean {
    if (this.abortController.signal.aborted) {
      this.stopReason = 'aborted';
      this.stopped = true;
      return true;
    }

    if (this.isTurnLimitReached()) {
      this.stopReason = 'max_turns';
      this.stopped = true;
      return true;
    }

    const budgetStatus = this.tokenBudget.checkBudget();
    if (budgetStatus === TokenBudgetStatus.EXCEEDED) {
      this.stopReason = 'budget_exhausted'; // P0-3：原 aborted（NON_CONVERGED 内，行为不变）
      this.stopped = true;
      return true;
    }

    return false;
  }

  private emitPhase(
    phase: TAORPhase,
    round: number,
    description?: string
  ): void {
    this.phaseCallbacks.onPhase?.({ phase, round, description });
    // trace：每个阶段步骤记录（持久化，fire-and-forget 不阻塞主循环）
    if (this.runId) {
      void this.runLogger.recordTrace({
        type: 'step',
        runId: this.runId,
        sessionId: this.taorConfig.sessionId,
        ts: new Date().toISOString(),
        turn: round,
        phase,
        name: phase,
        description,
        status: 'enter',
      });
    }
  }

  /**
   * #4（T9，2026-09-05）：骨架 ReActLoop.run 的 maxIterations 分支达上限时直接
   * finalize——若不在此前置置位，stopReason 停留在 'completed'，导致达上限时
   * ① checkpoint 不落盘（finalize 以 stopReason!=='completed' 为保存条件）；
   * ② 上游（PDCA/PDL）误判为正常完成。骨架先 yield max_iterations 再调本钩子，
   * 钩子在 finalize 之前执行，故在此置位即可正确收尾。
   */
  protected override async onMaxIterations(): Promise<void> {
    this.stopReason = 'max_turns';
    this.stopped = true;
    // T3-12（2026-10-13）：轮上限**接通挂起** —— 在既有轮间安全点落 `guard_suspend` 检查点并
    // 登记协调器（`kind='guard'`，reason='turn_limit'）；`GUARD_SUSPEND` 默认关 ⇒ 本调用零行为变更。
    await handleTaorGuardSuspend({
      sessionId: this.taorConfig.sessionId,
      reason: 'turn_limit',
      saveCheckpoint: (t) => this.saveCheckpoint(t),
    });
  }

  /**
   * 中止循环，在中止前保存检查点
   */
  override async abort(saveCheckpoint: boolean = true): Promise<void> {
    // A4（2026-09-04）：try-finally 保证中止必然执行——
    // saveCheckpoint 抛错不再阻断 abort（原实现 abort 可能永不执行，循环无法中止）
    try {
      if (
        saveCheckpoint &&
        this.taorConfig.enableCheckpoint &&
        this.turnCount > 0
      ) {
        await this.saveCheckpoint('before_abort');
      }
    } catch (error) {
      logger.warn('TAOR abort: saveCheckpoint 失败，继续中止', {
        sessionId: this.taorConfig.sessionId,
        turns: this.turnCount,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.abortController.abort();
      this.stopReason = 'aborted';
      this.stopped = true;
      logger.info('TAOR loop aborted', { turns: this.turnCount });
    }
  }

  /**
   * A6（2026-09-04）：≤3s 超时保护的检查点落盘（失败 warn，不抛）
   * 超时后不阻塞调用方；底层写入仍在进行（幂等场景可再次 flush）
   */
  private async _saveCheckpointGuarded(): Promise<void> {
    if (!(this.taorConfig.enableCheckpoint && this.turnCount > 0)) return;
    try {
      await Promise.race([
        this.saveCheckpoint('before_abort'),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('checkpoint 落盘超时（>3s）')),
            3000
          )
        ),
      ]);
    } catch (error) {
      logger.warn('checkpoint 落盘失败或超时（不阻断）', {
        sessionId: this.taorConfig.sessionId,
        turns: this.turnCount,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 登记一次进行中的检查点落盘（finalize 同步路径使用） */
  private _queueCheckpointFlush(): Promise<void> {
    const p = this._saveCheckpointGuarded();
    this._pendingCheckpointFlush = p;
    return p;
  }

  /**
   * 宿主退出兜底（A6，2026-09-04）：先 await 进行中的落盘，再补录一次确保最终态。
   * TAORLoop 是库代码，不自行注册 SIGINT/SIGTERM/exit——由宿主
   * （ChatManager 退出钩子链）调用本方法。幂等；无进行中 run 则无操作。
   */
  async flushCheckpoint(): Promise<void> {
    const pending = this._pendingCheckpointFlush;
    this._pendingCheckpointFlush = null;
    if (pending) await pending;
    await this._saveCheckpointGuarded();
  }

  /**
   * 获取上下文追踪器
   * 用于检查压缩历史、平均压缩比等指标
   */
  getContextTracker(): ContextTracker {
    return this.contextTracker;
  }

  /**
   * Steering 注入：在运行中向 Agent 发送新指令
   * 不中断当前工具执行，消息将在下一轮 THINK 阶段注入
   */
  injectSteering(message: string, source: SteeringSource = 'other'): void {
    const check = checkSteeringMessage(message);
    if (!check.ok) {
      logger.warn(`Steering message rejected: ${check.reason}`, check.meta);
      return;
    }
    // 标记为 steering role（区分系统注入和正常对话）；source 供 `context/steering` 事件追溯
    this.steeringQueue.push({ text: `[steering]\n${message}`, source });
    logger.info('Steering message queued', {
      sessionId: this.taorConfig.sessionId,
      queueLength: this.steeringQueue.length,
      source,
    });
  }

  /**
   * 注册待审批的 Inbox 项（Phase 3: Resume+Inbox 联动）
   * 工具审批提交到 Inbox 时调用，用于 checkpoint 保存和恢复联动
   */
  addPendingInboxItem(item: {
    itemId: string;
    source: 'permission' | 'pdca' | 'agent_question';
    toolCallId?: string;
    toolName?: string;
  }): void {
    this._pendingInboxItems.push(item);
    logger.debug('Pending inbox item registered', {
      itemId: item.itemId,
      source: item.source,
    });
  }

  /**
   * 重置循环状态
   */
  reset(): void {
    this.turnCount = 0;
    this.stopped = false;
    this.stopReason = 'completed';
    // N-42 补正：run 级初始化标志一并复位（下次 `run()` 入口重新初始化）
    this._runInitialized = false;
    this.tokenBudget.resetBudget();
    // A1：reset 同时复位入账基线——新 run 首轮按当前上下文全量入账一次。
    // 注：budget 与基线的"清/保留"语义与 P1-A2/A3 联动评审（字段级清单见方案文档）。
    this._lastBudgetedTokens = 0;
    this.abortController = new AbortController();
    this.lastCheckpointId = null;
    // A 阶段一（2026-09-05）：新 run 归属复位为 chat——避免上一条 goal run 的标记
    // 污染后续 checkpoint 保存（PDL 快路径在下一次 runCollect 时重新置 goal）。
    this._runKind = 'chat';
    this.currentPhase = TAORPhase.THINK;
    this.lastPrompt = '';
    this.conversationSummary = '';
    this.resumedFromCheckpoint = false;
    this.resumedCheckpointId = null;
    this.steeringQueue = [];
    // A2/A3（2026-09-04）：run 级守卫确定路径清理——上一条消息的熔断/疲劳/重试
    // 记录不再污染下一条消息；守卫复位在确定路径完成（不依赖 stopHook）。
    // 决策：loopDetector/errorRecovery/circuitBreaker/fileIOLoopDetector/verifier
    // 为 run 级噪音 → reset；dailyBudget 为跨 run 总量护栏 → 保留。
    this.loopDetector.reset();
    this.errorRecovery.resetAll();
    this.circuitBreaker.reset();
    this.fileIOLoopDetector.reset();
    this.ioWarnedTargets.clear();
    this.verifier.reset();
    this.toolCallStats.clear();
    this.roundProgress.reset();
    this._lastRoundHadToolErrors = false;
    this._forceContinueRound = false;
    // L3（2026-09-06）：回合质量重试计数随 run 归零（不跨 run 累积）
    this._incompleteRetries.empty = 0;
    this._incompleteRetries.planning = 0;
    this._pendingInboxItems = [];
    this._preApprovedToolCalls = [];
    // L1（2026-09-17）：输出上限随 run 复位——_effectiveMaxOutputTokens 逐轮翻倍累积
    // 且只在 reset() 缺席复位，跨步/跨 run 会一路翻到 64k 封顶；置 undefined 回到基线
    this._effectiveMaxOutputTokens = undefined;
    this.resetRunState();
    logger.info('TAOR loop reset');
  }
}

export function createTAORLoop(
  queryEngine: QueryEngine,
  config?: TAORLoopConfig,
  callbacks?: TAORPhaseCallback
): TAORLoop {
  return new TAORLoop(queryEngine, config, callbacks);
}
