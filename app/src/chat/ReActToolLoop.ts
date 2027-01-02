/**
 * ReActToolLoop — ToolLoopRunner 的 ReActLoop 骨架适配器（M1 细化版）
 *
 * P1-3 迁移：把 ToolLoopRunner 的 while(currentToolCalls.length > 0) 手写循环
 * 收敛到 ReActLoop 统一骨架。
 *
 * M1 细化 6 项（对照双跑一致性报告 §3.2）：
 *  1. 残缺工具调用重试（reason 流式路径：尾部残缺标签检测 + 重试一次）
 *  2. 交互恢复（act：requiresUserInteraction 工具 → pendingInteractions 等待答案）
 *  3. 周期性检查点（beforeReasoning：每 5 轮 saveCheckpointWithData）
 *  4. 循环检测（act：loopDetector.detect critical → 中止循环）
 *  5. 心跳进度数据（子类维护 completedToolNames/totalCompletedToolCount，供转换层聚合）
 *  6. maxTurns 提示文案（finalize：达 maxIterations 时附加提示）
 *
 * M1 致命缺口补齐（B0(M0) 对齐评审，2026-08-13）——对齐旧 ToolLoopRunner 状态机：
 *  A. 首轮 currentToolCalls 直接执行（流式主路径 LLM 已产出 tool_calls，禁止重复调 LLM）
 *  B. 工具结果消息落盘（createToolResultMessage + addAndPersistMessage）
 *  C. 下一轮消息回填（buildToolRoundMessages）+ 轮次推进（nextRound）+ unifiedTracker
 *  D. LLM 结果：stripBareExploration 清洗 + tool_calls metadata + 助手消息落盘
 *  E. 流式 LLM：完整清洗链（think 标签/图片修复/scrubber/orphan 标签）+ onStream + usage 上报
 *  F. 非流式 LLM：tools 参数透传（toolDefinitions）
 *  G. 流式检查点（streamingCheckpoint.onToolCompleted）+ completedToolCallIds 维护
 */

import { ReActLoop } from '@modules/query';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('chat:reactToolLoop');
// 二期 F2-1（2026-09-23 修复计划 §六）：终止原因类型（单一来源 = ReActLoop 判别器）
import type { TerminationReason, SteeringEntry } from '@modules/query';
// 2026-10-08（§1.6 红线审计修复）：steering 来源联合（单一事实源在 session 载荷契约）
import { createPathGuard } from '@modules/query';
// G-1（2026-10-11）：日预算闸门单一收口（逐轮复检用；与 `@modules/query` 同层，沿用既有直引形态）
import { checkDailyBudget } from '@modules/query/dailyBudgetGate.js';
// Task 5（债二-预算挂起续跑）：日预算耗尽挂起落点（协调器 + 特性开关）随钩子外移
// `./toolLoopHooks` ⇒ 本文件不再直接引用。
import type {
  ReActLoopConfig,
  ReasonResult,
  ActResult,
  ToolCallEntry,
  ReActEvent,
} from '@modules/query';
import type { ToolLoopContext, ToolLoopInput } from './ToolLoopRunner.js';
import { ToolTurnBudget } from './toolTurnBudget.js';
import { StreamingLlm } from './streamingLlm.js';
// S4（2026-12-11）：工具轮执行主体（循环检测 / 门控 / 交互等待 / 串行与并发批次 / 结果落账）
import { runToolActRound } from './toolActRound.js';
// S4（2026-12-11）：推理轮主体（LLM 调用 / 残缺重试 / 截断归因 / 助手消息投影）
import { runToolReasonRound } from './toolReasonRound.js';
import { ToolResultPostProcess } from './toolResultPostProcess.js';
import type { Message } from '@modules/session/types/message.js';
// B3-2（2026-09-23）：注入片段统一类型 —— 通道前缀由类型给出（唯一渲染入口 renderFragment）
import {
  createFragment,
  renderFragment,
  FRAGMENT_KIND_FIELD,
} from '@modules/context';
// M-7（2026-09-22）：续接指令文案**单一来源**（续接指令随 `agentIncompleteTurn.ts` 外移）
// 终稿 mermaid 预检与 R5 证据绑定已外移到 `./finalOutputValidation`（守 R04-001 行数）。
// S4（2026-12-11）：`context/steering` 落盘随钩子外移 `./toolLoopHooks`。
// P1-2 / P1-4（B2-4，2026-09-23）：轮级熔断 / 压缩停滞 ⇒ **落 Goal**（目标层可见"为何停下"）。
// 注意：`tasks/` 不是 `chat/`，此处不构成"反向层依赖"（与 goalTemplates 同向）。
// S4（2026-12-11）：落 Goal / 收尾投影已外移 `./toolLoopTermination` ⇒ 此处只保留原因码类型。
import type { GoalTurnReason } from '@modules/tasks';
import { resolveToolParamNames } from '@modules/tools';
// 2026-11-01：工具调用纠偏（同参数重复 / 跨轮重读已读文件）外移到 manager（守 R04-001 行数）
import { ToolCallCorrection } from './manager/toolCallCorrection';
// R4（2026-12-08）：同文件未变更的读取复用（主对话链；LRO 侧已有 repeatedReads）
import { ReadReuseCache } from './readReuseCache';
import {
  TurnProgressTracker,
  deriveProgressSignal,
  shouldConverge,
} from './turnProgress';
// R5（2026-12-08）：终稿校验（mermaid + 结论-证据绑定）外移，守 R04-001 行数
import { toolCallArgsKey } from '@openliri/infra/utils/toolCallKey';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import type { GateTier } from './services/DecisionGate';
// U-22/S1（2026-10-17）：终止输出/目标原因码外移（行为等价搬迁）
// S4（2026-12-11）：收尾（finalize / 投影 / 落 Goal / 终止副作用）整组外移
// `./toolLoopTermination` —— 本文件只保留薄委托与宿主快照。
import { mapTerminationToGoalReason } from './terminationOutput';
import {
  flushLoopTerminalSettlement,
  projectLoopFinalMessage,
  resolveLoopTerminationOutput,
  settleGoalForTurnNow as settleGoalNow,
  settleLoopTerminalState,
} from './toolLoopTermination';
// U-22/S1（2026-10-17）：reason 前钩子（清理/动态上限/检查点/上下文保护）外移
// S4（2026-12-11）：钩子接线（预算挂起 / reason 前 / 不完整回合 / 终稿校验 / steering /
// run 级复位）整组外移 `./toolLoopHooks` —— 本文件只保留薄委托与宿主依赖。
import {
  isLoopCompactionStalled,
  resetLoopRunState,
  runBeforeReasoningHook,
  runBudgetExhaustedHook,
  runFinalOutputValidationHook,
  runIncompleteTurnHook,
  runMaxIterationsSummary,
  runSanitizeForNewTaskHook,
  runSteeringHook,
  shouldLoopContinue,
} from './toolLoopHooks';
// L2（2026-12-12）：四个外移主体的宿主装配收进**单一依赖面**（`toolLoopHosts`）
import {
  buildToolLoopHosts,
  createLoopRunFlags,
  type ReActToolLoopState,
  type ToolLoopHostPorts,
  type ToolLoopHosts,
} from './toolLoopHosts';
import {
  loadNegotiationState,
  createNegotiationState,
  type NegotiationState,
} from './services/NegotiationState';
import { getRuntimeConfig } from '@openliri/infra/config';

export class ReActToolLoop extends ReActLoop<
  ToolLoopInput,
  ToolLoopContext,
  Message
> {
  private ctx: ToolLoopContext;
  private input: ToolLoopInput;

  private loopState: ReActToolLoopState;

  /**
   * L2（2026-12-12）：run 级可变标记（跨轮/跨帧原地回写；字段说明见 `./toolLoopHosts`）。
   *
   * 从 15 个散落的类字段收进一个对象：四个宿主直接读写字段，不再为每个标记各生成一对
   * getter/setter 闭包（那是"同一事实多处表达"的来源）。
   */
  private readonly flags = createLoopRunFlags();
  /**
   * L2（2026-09-06）：PathGuard 越界路径防护（对齐 batch 三守卫；仅 deny 列表命中才拦截）
   * 2026-09-29：注入**运行期注册表**派生解析器 ⇒ 覆盖静态名单外的工具（含 MCP 动态工具）
   */
  private readonly pathGuard = createPathGuard({
    resolvePathArgKeys: resolveToolParamNames,
  });

  /** v3：交互心跳间隔（前端 STREAM_IDLE_TIMEOUT_MS=60s，10s 留 5 次余量）+ 最大等待（防资源泄漏） */
  private static readonly INTERACTION_HEARTBEAT_MS = 10_000;
  private static readonly INTERACTION_MAX_WAIT_MS = 10 * 60_000;
  /** R2（2026-09-16）：压缩稳态豁免比例——上下文占用低于模型窗口该比例（0.6）视为"容量充足" */
  private static readonly COMPACT_STEADY_RATIO = 0.6;
  /** R2：压缩连续 no_effect 达到该次数后，才允许在低占用时稳态跳过本轮压缩 */
  private static readonly COMPACT_NO_EFFECT_SKIP_THRESHOLD = 2;
  /** R2（2026-09-16）：路径①分层窗口压缩的退避封顶——30s 基础间隔按 no_effect 次数指数增长，
   *  上限 5min，防止"每次触发都白跑 + 无退避"导致 CPU 高频空转 */
  private static readonly LAYER_COMPACT_BACKOFF_CAP_MS = 5 * 60 * 1000;
  /** R4（2026-09-16）：任务硬收敛窗口——距工具轮次上限还剩该轮数时，注入强制收尾 steering（软收敛非硬熔断） */
  private static readonly CONVERGE_WINDOW = 5;
  /** 观察点修复（2026-08-26）：会话级总时长上限（默认 3 小时，env 可覆盖） */
  private static readonly MAX_TOTAL_DURATION_MS =
    getRuntimeConfig<number>('chat.reactLoop.maxDurationMs') ||
    3 * 60 * 60 * 1000;
  /** 动态工具轮次上限（2026-09-01：长程任务卡壳治理，对标 PDCA max(20, steps*5)）
   *  常量统一来自 loopTurnLimits（调用方分级单一事实来源）：
   *  基础阈值 ctx.maxToolTurns（默认 30，env MAX_TOOL_TURNS/MAX_TAOR_TURNS 可覆盖）；
   *  每 1 个未完成 todo task 扩容 DYNAMIC_TURNS_PER_PENDING_TODO 轮，硬顶 MAX_DYNAMIC_TOOL_TURNS_CAP。
   *  长任务（有 todo 清单）自动获得更多轮次，简单对话（无 todo）保持基础阈值。 */
  /** 会话开始时间（总时长上限检查用） */
  private readonly startedAt = Date.now();
  /** P2-3（2026-09-02）/ 2026-11-01：工具调用纠偏（同参数重复 + 跨轮重读已读文件） */
  private readonly _toolCallCorrection = new ToolCallCorrection({
    argsKey: toolCallArgsKey,
    getToolTurn: () => this.loopState.toolTurnCount,
    getSessionId: () => this.ctx.session.id,
    pushReminder: (text) => {
      this.loopState.messages.push({
        role: 'user',
        content: renderFragment(createFragment({ kind: 'system', text })),
        [FRAGMENT_KIND_FIELD]: 'system',
      } as Record<string, unknown>);
    },
    markCorrectionPending: () => {
      this.repeatCorrectionPending = true;
    },
    requestForceConverge: (reason) => this.requestForceConverge(reason),
  });
  /** R4（2026-12-08）：同文件未变更时的读取复用（每 run 复位） */
  private readonly readReuse = new ReadReuseCache();
  /** P2-2（2026-12-21）：回合进展账本（每 run 复位） */
  private readonly turnProgress = new TurnProgressTracker();
  /** 动态上限固定基础值（构造时确定，env MAX_TOOL_TURNS/MAX_TAOR_TURNS 覆盖），
   *  动态扩容基于此值而非已扩容值，避免每轮重复叠加 */
  private readonly baseMaxToolTurns: number;
  /** 实例级可配置（测试缩短心跳间隔用），默认取 static 常量 */
  private heartbeatMs: number;
  private maxWaitMs: number;
  /** DecisionGate 门控强度（undefined 表示门控未启用，对齐设计方案 §5.1） */
  private gateTier?: GateTier;
  /** 协商状态（跨消息持久化，null 表示未启用协商引擎） */
  private negotiationState: NegotiationState | null = null;

  /**
   * Todo 扩容 / 轮次预算 / 长任务信号（C8 纯搬迁，2026-10-05，见 `toolTurnBudget.ts`）。
   * 宿主状态经 getter 惰性读取（`loopState`/`ctx`/`baseMaxToolTurns` 均在构造期后才就绪）。
   */
  private readonly toolTurnBudget = new ToolTurnBudget({
    getLoopState: () => this.loopState,
    getCtx: () => this.ctx,
    getBaseMaxToolTurns: () => this.baseMaxToolTurns,
  });

  /**
   * LLM 流式/清洗/用量（C4 纯搬迁，2026-10-05，见 `streamingLlm.ts`）。
   * 宿主状态经 getter/setter 读写（`loopState`/`ctx`/`config`/`state`/`input` 与三个
   * 跨簇标记字段均在构造期后就绪，且 run 期内可变）。
   */
  private readonly streamingLlm = new StreamingLlm({
    getCtx: () => this.ctx,
    getLoopState: () => this.loopState,
    getConfig: () => this.config,
    getState: () => this.state,
    getInput: () => this.input,
    getBoostNextReasonMaxTokens: () => this.flags.boostNextReasonMaxTokens,
    setBoostNextReasonMaxTokens: (value) => {
      this.flags.boostNextReasonMaxTokens = value;
    },
    getSupersedeNextRoundText: () => this.flags.supersedeNextRoundText,
    setSupersedeNextRoundText: (value) => {
      this.flags.supersedeNextRoundText = value;
    },
    getLastRoundHadThinking: () => this.flags.lastRoundHadThinking,
    setLastRoundHadThinking: (value) => {
      this.flags.lastRoundHadThinking = value;
    },
  });

  /**
   * 工具结果后处理 / 循环守卫（C3 纯搬迁，2026-10-05，见 `toolResultPostProcess.ts`）。
   * 宿主状态经 getter/闭包读写（`loopState`/`ctx` 与基类 `steeringQueue`/`completedWork`，
   * 以及 B1/B3 模块读数均在构造期后就绪，且 run 期内可变）。
   */
  private readonly toolResultPostProcess = new ToolResultPostProcess({
    getCtx: () => this.ctx,
    getLoopState: () => this.loopState,
    getActiveToolRoundMessageId: () =>
      this.streamingLlm.activeToolRoundMessageId(),
    pushSteering: (text) => {
      // 2026-10-08（§1.6）：来源 = 循环守卫（工具结果后处理）
      this.queueSteering(text, 'loop-guard');
    },
    getCompletedWork: () => this.completedWork,
    recordPendingTodo: (todoData) =>
      this.toolTurnBudget._recordPendingTodo(todoData),
    // 2026-12-07：重读守卫连续触发 ⇒ 收口（限制剩余轮次，走 onMaxIterations 文字总结）
    requestForceConverge: (reason) => this.requestForceConverge(reason),
  });

  constructor(
    ctx: ToolLoopContext,
    input: ToolLoopInput,
    config?: Partial<ReActLoopConfig> & {
      interactionHeartbeatMs?: number;
      interactionMaxWaitMs?: number;
      gateTier?: GateTier;
    }
  ) {
    super({
      maxIterations: ctx.maxToolTurns,
      abortSignal: ctx.abortSignal,
      // 可诊断性（2026-09-26）：预算相关日志（budget_exhausted / grace_call）需能对到会话
      sessionId: ctx.session.id,
      ...config,
    });
    this.ctx = ctx;
    this.input = input;
    // 固定基础值：config 展开可能覆盖 maxIterations，取最终生效值
    this.baseMaxToolTurns = this.config.maxIterations;
    this.heartbeatMs =
      config?.interactionHeartbeatMs ?? ReActToolLoop.INTERACTION_HEARTBEAT_MS;
    this.maxWaitMs =
      config?.interactionMaxWaitMs ?? ReActToolLoop.INTERACTION_MAX_WAIT_MS;
    this.gateTier = config?.gateTier;
    // 加载或创建协商状态（跨消息持久化恢复）
    this.negotiationState = loadNegotiationState(ctx.session.id);
    if (!this.negotiationState) {
      this.negotiationState = createNegotiationState(ctx.session.id, {
        tier: this.gateTier,
      });
    }
    this.loopState = {
      messages: [...input.apiMessages],
      assistantMessage: input.assistantMessage ?? null,
      toolTurnCount: 0,
      llmCallCount: 0,
      completedToolNames: [],
      totalCompletedToolCount: 0,
      completedToolCallIds: [],
      loopDetected: null,
      pendingTodos: [],
      /** R2（2026-09-16）：工具轮内压缩连续 no_effect 次数——达到阈值后在低用量时稳态跳过，避免每轮白跑重 token */
      consecutiveCompactNoEffect: 0,
    };
  }

  /** 8.4③（2026-09-16，治缺陷 2/3）：履约 resetRunState() 契约 + 恢复基础轮次上限。
   * 复用实例（如 batch 缓存）时避免跨 run 状态污染与扩容值残留。
   *
   * 2026-09-25（跨 run 预算，spec §3.5 最小变体）：起始额度由"**任务累计消耗**"推导 ——
   * 续段**不回退续期斜坡**（拿 `base + renewal(累计)` 而非从 `base` 重来），
   * 但本段仍可再至 `MAX_DYNAMIC_TOOL_TURNS_CAP` ⇒ 长任务可持续推进（不设任务级总量上限）。 */
  override async *run(
    input: ToolLoopInput
  ): AsyncGenerator<ReActEvent, Message> {
    this.resetRunState();
    // P0-3：每 run 复位会话级 detector（与 TAOR 对齐，避免跨 run 历史污染）
    this.ctx.loopDetector.reset();
    this.toolTurnBudget._initToolTurnBudget();
    this.config.maxIterations = this._resolveDynamicMaxIterations().max;
    return yield* super.run(input);
  }

  /**
   * G-1（2026-10-11）：**对话类**入口的每日预算**逐轮**复检（S3 后硬闸门=金额轨）。
   *
   * 对齐 `TAORLoop.beforeReasoning`（`packages/query/src/query/TAORLoop.ts:1099-1128`）的语义：每轮模型
   * 请求前判定一次；`allowed === false` ⇒ 由骨架置 `budget_exhausted` 相位并 `finalize`
   * （**不抛错**，与 `maxIterations` 达上限同类收束）。
   *
   * **估算口径**：`estimatedTokens: 0` —— 循环内以**实际已用量**为准（发送前那一次已做估算预扣，
   * 见 `preSendContextProtection`）。避免逐轮叠加估算导致"越跑越保守"把正常轮次误杀。
   */
  protected override dailyBudgetAllowsNextTurn(): boolean {
    return checkDailyBudget({
      sessionId: this.ctx.session.id,
      estimatedTokens: 0,
    }).allowed;
  }

  /**
   * Task 5（债二-预算挂起续跑）：日预算耗尽 ⇒ 落流式挂起检查点 + 登记协调器。
   *
   * 只处理 `kind === 'daily'`：`'loop'` 是**上下文窗口**预算（`createStreamBudget`），
   * 与日预算放行（relief）正交 ⇒ 挂起它并无"续跑"语义（放行也不能解除窗口预算）。
   * 整体由 `BUDGET_SUSPEND_RESUME`（**默认开**）门控 ⇒ 关时零行为变更（直接 return）。
   */
  protected override async onBudgetExhausted(
    kind: 'loop' | 'daily'
  ): Promise<void> {
    const delegateResult = runBudgetExhaustedHook(this.hosts().hooks, kind);
    return delegateResult;
  }

  /**
   * 骨架 hook：每轮 reason 前（U-22/S1 外移；实现在 `./agentPreReasoning`，行为等价搬迁）。
   */
  protected override async beforeReasoning(): Promise<void> {
    const delegateResult = runBeforeReasoningHook(this.hosts().hooks);
    return delegateResult;
  }

  /**
   * L2（2026-12-12）：宿主装配的**唯一入口**（四个主体的构造已合并到 `./toolLoopHosts`）。
   *
   * 每次调用重建：快照字段（`config` / `consts` / 终止原因 / 轮次）与 run 级标记都在
   * **调用时**取值 ⇒ 跨 run 复位后读到的是最新值。
   */
  private hosts(): ToolLoopHosts {
    const delegateResult = buildToolLoopHosts(this.hostPorts());
    return delegateResult;
  }

  /** 宿主依赖面（实例引用 + 少数委派；边界与理由见 `./toolLoopHosts` 的 `ToolLoopHostPorts`） */
  private hostPorts(): ToolLoopHostPorts {
    return {
      ctx: this.ctx,
      input: this.input,
      loopState: this.loopState,
      config: this.config,
      state: this.state,
      flags: this.flags,
      consts: {
        convergeWindow: ReActToolLoop.CONVERGE_WINDOW,
        layerCompactBackoffCapMs: ReActToolLoop.LAYER_COMPACT_BACKOFF_CAP_MS,
        compactSteadyRatio: ReActToolLoop.COMPACT_STEADY_RATIO,
        compactNoEffectSkipThreshold:
          ReActToolLoop.COMPACT_NO_EFFECT_SKIP_THRESHOLD,
      },
      startedAt: this.startedAt,
      maxTotalDurationMs: ReActToolLoop.MAX_TOTAL_DURATION_MS,
      heartbeatMs: this.heartbeatMs,
      maxWaitMs: this.maxWaitMs,
      pathGuard: this.pathGuard,
      gateTier: this.gateTier,
      negotiationState: this.negotiationState,
      streamingLlm: this.streamingLlm,
      toolResultPostProcess: this.toolResultPostProcess,
      readReuse: this.readReuse,
      toolTurnBudget: this.toolTurnBudget,
      toolCallCorrection: this._toolCallCorrection,
      getTerminationReason: () => this.getTerminationReason(),
      getForceConvergeReason: () => this.getForceConvergeReason(),
      getSupersededConvergeReasons: () => this.getSupersededConvergeReasons(),
      isCompactionStalled: () => this.isCompactionStalled(),
      resolveDynamicMaxIterations: () => this._resolveDynamicMaxIterations(),
      queueSteering: (text, source) => this.queueSteering(text, source),
      pushSteering: (text, source) => {
        this.steeringQueue.push({ text, source });
      },
      settleGoalForTurnNow: (reason) => this.settleGoalForTurnNow(reason),
      mapTerminationToGoalReason: (reason) =>
        this.mapTerminationToGoalReason(reason),
      emitProjection: (message) => this._emitProjection(message),
    };
  }

  /**
   * 新任务首轮清理旧任务残留（U-22/S1 外移；实现在 `./agentPreReasoning`）。
   */
  private _sanitizeForNewTask(): void {
    runSanitizeForNewTaskHook(this.hosts().hooks);
  }

  /** S0（2026-12-11）：循环体写盘的**唯一**通道 —— 只投递投影事件，直调清零 */
  private _emitProjection(message: Message): void {
    void this.ctx.emitMessageProjection({
      type: 'message/append',
      sessionId: this.ctx.session.id,
      message,
    });
  }

  /** 长任务信号（公开读数，供宿主做**运行中分流**判定 —— D3，2026-09-25）。
   * 纯读数、无副作用；宿主（`streamMessageFlow` → `ChatManager`）据此决定是否走既有升级通道接
   * PDCA 编排（闸门见 `chat/longTaskEscalation.ts`）。
   */
  getLongTaskSignal(): {
    isLongTask: boolean;
    pendingTodoCount: number;
    consumedTurns: number;
  } {
    return this.toolTurnBudget.getLongTaskSignal();
  }

  /** 动态扩容计算：基础阈值 + 未完成 todo 项数 × 每项轮次 + 探索续期，封顶 500（实现见 `toolTurnBudget`） */
  private _resolveDynamicMaxIterations(): {
    max: number;
    breakdown: {
      pendingTodoCount: number;
      todo: number;
      fetch: number;
      renewal: number;
      /** 跨 run 基线（同任务已消耗） */
      baseline: number;
      /** 任务累计消耗 = 基线 + 本段轮次 */
      taskConsumed: number;
    };
  } {
    return this.toolTurnBudget._resolveDynamicMaxIterations();
  }

  protected async *reason(
    _input: ToolLoopInput,
    context?: ToolLoopContext
  ): AsyncGenerator<ReActEvent, ReasonResult<ToolLoopContext>> {
    return yield* runToolReasonRound(_input, context, this.hosts().reason);
  }

  protected async *act(
    calls: ToolCallEntry[],
    _context?: ToolLoopContext
  ): AsyncGenerator<ReActEvent, ActResult> {
    const actResult = yield* runToolActRound(calls, this.hosts().act);
    this.recordTurnProgress(actResult.results);
    return actResult;
  }

  private recordTurnProgress(
    results: ReadonlyArray<{
      toolCallId?: string;
      name?: string;
      status?: string;
      failureKind?: string;
    }>
  ): void {
    const signal = deriveProgressSignal(
      results,
      this._toolCallCorrection.getLastTurnReadNovelty()
    );
    const snapshot = this.turnProgress.record(signal);
    const decision = shouldConverge(snapshot);
    if (decision.reason === 'repeated_failure') {
      this.queueSteering(
        `连续多轮出现同类工具失败（${signal.category ?? 'unknown'}）。` +
          `请先调整工具选择或参数，基于已有错误信息换一种策略，不要重复失败路径。`,
        'loop-guard'
      );
      return;
    }
    if (decision.converge && decision.reason === 'no_progress') {
      this.requestForceConverge('exploration_fatigue');
    }
  }

  protected shouldContinue(
    _input: ToolLoopInput,
    result: ReasonResult<ToolLoopContext>
  ): boolean {
    const delegateResult = shouldLoopContinue(this.hosts().hooks, result);
    return delegateResult;
  }

  /** 2026-12-10：把 `onMaxIterations()` 生成的总结交给基类（收敛原因走 error 族时拼进正文）。 */
  protected override getMaxIterationsSummary(): string | undefined {
    return this.loopState.maxIterationsSummary;
  }

  /**
   * 对标 hermes（2026-09-01）：达最大轮次时做一次不带 tools 的总结请求生成收尾总结。
   * 失败/超时不阻塞收尾（回退为 finalize 默认提示，CS03）。
   * S4（2026-12-11）：实现外移 `./toolLoopHooks#runMaxIterationsSummary`（行为不变）。
   */
  protected override async onMaxIterations(): Promise<void> {
    const delegateResult = runMaxIterationsSummary(this.hosts().hooks);
    return delegateResult;
  }

  /** 压缩是否处于"压不动且吃紧"（判据与注释见 `./toolLoopHooks#isLoopCompactionStalled`） */
  private isCompactionStalled(): boolean {
    const delegateResult = isLoopCompactionStalled(this.hosts().hooks);
    return delegateResult;
  }

  /**
   * 不完整回合检测（U-22/S1 外移；实现在 `./agentIncompleteTurn`，行为等价搬迁）。
   */
  protected override async onIncompleteTurn(
    result: ReasonResult<ToolLoopContext>,
    _context?: ToolLoopContext
  ): Promise<boolean> {
    const delegateResult = runIncompleteTurnHook(this.hosts().hooks, result);
    return delegateResult;
  }

  /**
   * P1-1②（2026-09-28）：**终稿校验** —— mermaid 结构预检失败 ⇒ 注入修正指令、本轮内重试一次。
   *
   * 为什么在**循环内**而不是收尾后（`StreamPipeline.postProcess`）：收尾后的 steering 只能在
   * **下一次请求前**生效（跨轮，且用户已先看到坏图）；此处返回 `true` ⇒ 骨架 `continue`，
   * 同一轮内模型立刻拿到修正指令 ⇒ 用户最终看到的是**修正后**的回复（真自纠回路）。
   *
   * §1.6 红线：修正指令是**模型可见输入** ⇒ 先落 `validation/injected`（`text` ＝ 注入正文），
   * 再经 `steeringQueue` 注入 —— `[STEERING] ` 前缀由 `onSteering` 的片段类型拼装，
   * 故事件 `text` 不含前缀（与 `goal/injected` 同口径）。
   */
  protected override async onFinalOutputValidation(
    result: ReasonResult<ToolLoopContext>,
    _context?: ToolLoopContext
  ): Promise<boolean> {
    const delegateResult = runFinalOutputValidationHook(
      this.hosts().hooks,
      result
    );
    return delegateResult;
  }

  /** 下沉自 TAORLoop（2026-09-01）：steering 消息注入到工具轮对话上下文，下一轮 reason 生效 */
  protected override async onSteering(entries: SteeringEntry[]): Promise<void> {
    const delegateResult = runSteeringHook(this.hosts().hooks, entries);
    return delegateResult;
  }

  /**
   * 2026-12-25：step 边界消费持久化输入队列（queued → admitted）。
   * 先落 admitted 事件并 flush 耐久屏障，再交给 onSteering 注入模型上下文。
   */
  protected override async collectDurableSteering(): Promise<SteeringEntry[]> {
    const read = this.ctx.readSessionEvents;
    if (!read) return [];
    try {
      const events = await read(this.ctx.session.id);
      const { deriveSessionInputQueue } =
        await import('@modules/session/kernel/SessionInputQueue');
      const queued = deriveSessionInputQueue(events).filter(
        (item) => item.status === 'queued'
      );
      if (queued.length === 0) return [];
      const admitted: SteeringEntry[] = [];
      for (const item of queued) {
        const result = await this.ctx.appendStreamEvent?.(this.ctx.session.id, {
          type: 'context/steering',
          schemaVersion: 1,
          seq: 0,
          time: Date.now(),
          sessionId: this.ctx.session.id,
          data: {
            message: item.text,
            text: item.text,
            source: item.source,
            inputId: item.inputId,
            status: 'admitted',
            createdAt: item.createdAt,
          },
        } as never);
        if (result && result.ok === false) continue;
        admitted.push({ text: item.text, source: item.source as never });
      }
      if (admitted.length > 0) {
        await this.ctx.ensureDurabilityBarrier?.(
          this.ctx.session.id,
          'before_next_step'
        );
      }
      logger.info('reactToolLoop:durable_input_admitted', {
        sessionId: this.ctx.session.id,
        count: admitted.length,
      });
      return admitted;
    } catch (err) {
      logger.warn('reactToolLoop:durable_input_consume_failed', {
        sessionId: this.ctx.session.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /**
   * 二期 F2-4（2026-09-23 修复计划 §六）：run 级复位"回合质量重试计数"。
   *
   * 对齐 `TAORLoop.reset()` 的**既有先例**（其注释原文：'回合质量重试计数随 run 归零
   * （不跨 run 累积）'）。此前本类的 `_incompleteRetries` 只有初始化与累加、**全类无
   * 任何清零** ⇒ 实为"任务级终身一次"：第二次空回复直接放行 → 空正文。
   *
   * 注：TAORLoop 的键集只有 2 个（`empty` / `planning`），本类有 5 个 ⇒ 全部纳入。
   * `resetRunState()` 由宿主在每次 run 前调用（见 `ReActLoop.resetRunState` 注释）。
   * S4（2026-12-11）：逐项复位实现外移 `./toolLoopHooks#resetLoopRunState`（行为不变）。
   */
  protected override resetRunState(): void {
    super.resetRunState();
    resetLoopRunState(this.hosts().hooks);
    this.turnProgress.reset();
  }

  /** A2（2026-09-05）：循环检测终止由 loopState.loopDetected 判别（供骨架访问器） */
  protected override isLoopDetectedReason(): boolean {
    return this.loopState.loopDetected != null;
  }

  /**
   * 轮级熔断 / 压缩停滞 / 终止 ⇒ **落 Goal 状态**的执行体（P1-2 / P1-4 / N2，二期 F3-1 起可 await）。
   *
   * - **零回归**：该会话无未终结目标时 `settleGoalForTurn` 立即返回 `null`（不建行、不写库）；
   * - **不掩盖失败**：catch 留痕（CS03）——目标状态属"意图/观测面"，落盘失败**不得抛出**给收尾路径；
   * - **可观测**（二期 F3-1 / 治 N4）：改为返回 Promise，由调用方决定 await 还是显式 detach
   *   —— 原实现为 fire-and-forget，调用方**无法感知、无法重试、无法断言**。
   *
   * L2（2026-12-12）：保留为宿主方法（不直接调模块函数）—— 实例级替身/诊断据此观测副作用次数。
   */
  private async settleGoalForTurnNow(reason: GoalTurnReason): Promise<void> {
    const delegateResult = settleGoalNow(this.ctx.session.id, reason);
    return delegateResult;
  }

  /**
   * 终止原因 ⇒ 目标层原因码（U-22/S1 外移；实现在 `./terminationOutput`）。
   * S4（2026-12-11）：调用点随收尾外移 `./toolLoopTermination`，本方法保留为宿主唯一入口
   * （实例级替身 / 诊断仍可观察到该判定）。
   */
  private mapTerminationToGoalReason(
    reason: TerminationReason
  ): GoalTurnReason | null {
    const delegateResult = mapTerminationToGoalReason(reason);
    return delegateResult;
  }

  protected finalize(): Message {
    // 二期 F2-3（2026-09-23 修复计划 §六）：`finalize` = **纯投影**（可重入）+ **幂等**副作用。
    // 背景（N1）：本方法每轮**至少被调用 2 次**（`run()` 的 return 值 + `streamMessageFlow`
    // 的 `getAssistantMessage()`），而 `getAssistantMessage()` 只是转调本方法 ⇒ 它实际是
    // "带写库副作用的 getter"（D3）；原实现在 loopDetected 分支内**直接**发副作用
    // ⇒ 重复取消息会重复落 Goal、加速把目标打成 failed。
    const host = this.hosts().termination;
    const msg = projectLoopFinalMessage(host);
    settleLoopTerminalState(host);
    return msg;
  }

  /**
   * 三期 F3-1（2026-09-23 修复计划 §六）：等待本轮终止副作用落定（**幂等**）。
   *
   * 由轮次边界（`streamMessageFlow` 取到最终消息之后）调用 ⇒ 落盘失败/耗时**可被 await
   * 观测与断言**，而不是只留一条无人可等的 `warn`（治 N4 / D2）。
   * 未发起过副作用（如正常完成无需落 Goal）⇒ 立即 resolve。
   */
  async flushTerminalSettlement(): Promise<void> {
    await flushLoopTerminalSettlement(this.hosts().termination);
  }

  // ─── 私有辅助 ───────────────────────────────────────

  /**
   * G12（2026-08-23）：骨架 run() 产出的 tool_start/tool_end 事件携带工具轮消息 id，
   * 供 reactEventsToChunks 透传到 SSE chunk（前端工具轮块归属对位）。
   */
  protected override getCurrentMessageId(): string | undefined {
    return this.streamingLlm.currentMessageId();
  }

  /** 供调用点读取最终消息（A2 runCollect 取 return 值即达）。
   *  始终走 finalize()：其内部已按 正常消息 → 循环检测提示 → maxTurns 提示 → lastError 分支处理，
   *  直接返回 loopState.assistantMessage 会跳过提示分支（循环检测/maxTurns 下消息缺失）。 */
  getAssistantMessage(): Message {
    return this.finalize();
  }

  /**
   * 2026-09-01：终止提示（达上限 / 循环检测 / 预算耗尽 / 推理错误 / 主动停止 / 空回复兜底）。
   * finalize 生成的终止提示只在最终消息里，不在 loop.run 事件流（reactEventsToChunks
   * 不产出）——调用点需补发 text chunk，否则前端流式收不到（实测 fullContentLength 0，
   * 用户对任务中断无感知）。
   *
   * 一期 F1-1（2026-09-23 修复计划）：改由 `resolveTerminationOutput()` **单一来源**提供，
   * 与 finalize 落库正文逐字相等（此前本方法是第二份硬编码，且只覆盖 2/4 类终止）。
   */
  getTerminationTip(): string {
    const result = resolveLoopTerminationOutput(
      this.hosts().termination
    ).suffix;
    return result;
  }

  /** 供转换层聚合心跳（M1c）：已完成工具名（去重）+ 执行总次数 */
  getHeartbeatData(): {
    completedToolNames: string[];
    totalCompletedToolCount: number;
  } {
    return {
      completedToolNames: [...this.loopState.completedToolNames],
      totalCompletedToolCount: this.loopState.totalCompletedToolCount,
    };
  }

  /** 取走并清空待产出的 todo 数据（M1c：供调用点转 todo chunk，对齐旧类 yield todo） */
  getPendingTodos(): TodoBlockData[] {
    const todos = this.loopState.pendingTodos;
    this.loopState.pendingTodos = [];
    return todos;
  }
}
