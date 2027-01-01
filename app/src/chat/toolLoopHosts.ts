// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * toolLoopHosts —— 工具循环四个外移主体的**单一宿主依赖面**（L2，2026-12-12）
 *
 * **来源**：`chat/ReActToolLoop.ts` 曾为四个外移主体各建一份宿主构造器
 * （`hookHost` / `toolReasonHost` / `toolActHost` / `terminationHost`），四份 getter/setter
 * 闭包各铺一遍，合计 ~150 行且**同一事实在多处重复表达**（如"待落盘消息 id"在三份宿主里
 * 各有一条读写闭包）。
 *
 * **做法**（先例 `ChunkPumpState`，跨帧可变状态用**可变状态对象原地回写**）：
 *  1. run 级标记收进 `LoopRunFlags` 一个对象 ⇒ 宿主直接读写字段，不再逐字段生成闭包；
 *  2. 类只暴露**一个** `ToolLoopHostPorts` 依赖面（实例引用 + 少数委派）；
 *  3. 四个宿主由 `buildToolLoopHosts()` **一处装配**，各自的类型仍由各模块自述（不复制）。
 *
 * **边界**：本模块只做接线，**不引入任何新的判定**；行为与拆分前逐字等价。
 *
 * 日志 module 名仍为 `chat:reactToolLoop`（与拆分前一致，日志检索口径不变）。
 */

import type {
  ReActState,
  TerminationReason,
  ToolCallEntry,
} from '@modules/query';
import type { GoalTurnReason } from '@modules/tasks';
import type { Message } from '@modules/session/types/message.js';
import type { SteeringSource } from '@modules/session/types/eventPayloads';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import type { QuestionData } from '@modules/runtime/api/CoreAPI.js';
import { hasActivePendingInteraction } from '@openliri/infra/utils/pendingInteractions';
import {
  registerInteraction,
  type AgentInteractionDeps,
} from './agentInteraction';
import {
  INITIAL_INCOMPLETE_RETRIES,
  type IncompleteRetries,
} from './agentIncompleteTurn';
import { noteDemandAsk } from './interactionAutoApprove';
import type { GateTier } from './services/DecisionGate';
import type { NegotiationState } from './services/NegotiationState';
import type { ReadReuseCache } from './readReuseCache';
import type { StreamingLlm } from './streamingLlm';
import type { ToolCallCorrection } from './manager/toolCallCorrection';
import type { ToolResultPostProcess } from './toolResultPostProcess';
import type { ToolTurnBudget } from './toolTurnBudget';
import type { ToolLoopContext, ToolLoopInput } from './ToolLoopRunner.js';
import type { ToolActHost } from './toolActRound';
import type { ToolReasonHost } from './toolReasonRound';
import type { ToolLoopHookConsts, ToolLoopHookHost } from './toolLoopHooks';
import type { ToolLoopTerminationHost } from './toolLoopTermination';

/** 工具循环自持的跨轮状态（原 `ReActToolLoop` 私有接口，L2 迁入本模块） */
export interface ReActToolLoopState {
  messages: Record<string, unknown>[];
  assistantMessage: Message | null;
  toolTurnCount: number;
  llmCallCount: number;
  completedToolNames: string[];
  totalCompletedToolCount: number;
  completedToolCallIds: string[];
  loopDetected: { detector: string; message: string } | null;
  /** 工具结果携带的 todo 数据（供转换层产出 todo chunk，对齐旧类 extractTodoData） */
  pendingTodos: TodoBlockData[];
  /** 达上限收尾总结（对标 hermes 2026-09-01：onMaxIterations 不带 tools 总结请求的结果，finalize 使用） */
  maxIterationsSummary?: string;
  /** P10（2026-09-01）：本轮循环是否涉及外部获取/技能探索（web_fetch/web_search/skill_view 等）——
   *  用于无 todo 时的动态轮次扩容（此类任务需要多轮尝试）。 */
  hasExternalFetchActivity?: boolean;
  /** R2（2026-09-16）：工具轮内压缩连续 no_effect 次数——达到阈值后在低用量时稳态跳过，避免每轮白跑重 token */
  consecutiveCompactNoEffect: number;
  /**
   * 最近一次实测的上下文占用比（2026-09-22，"压缩失败暂停续接"判据）。
   *
   * 事实来源：`unifiedTracker.checkBeforeRequest()` 的 `ratio`（每轮发送前实测）。
   * 与 `consecutiveCompactNoEffect` 组合可区分"压不动**且**吃紧"与"低占用会话"。
   */
  lastCompactRatio?: number;
  /** `beforeReasoning` 段写入的 run 级标记（复位见 `resetRunState()`） */
  noEffectNoticeEmitted?: boolean;
  lastPeriodicCheckpointTurn?: number;
  /** P0-1（issue #1816）：上一次注入计量表的工具轮次（同轮重入不重复注入） */
  lastMeterTurn?: number;
}

/**
 * run 级可变标记（跨轮 / 跨帧**原地回写**）。
 *
 * 与 `loopState` 的分界：`loopState` 是"会话可见的读数"（会进投影/落库），本对象是
 * "本段 run 的过程标记"（只影响判定与宿主装配），故生命周期同为一次 `run()`。
 */
export interface LoopRunFlags {
  /** 分层窗口压缩最近触发时间（防抖用，最小间隔见 `agentPreReasoning.ts`） */
  lastLayerCompactAt: number;
  /** 本轮 reason 是否产出 thinking（reasoning-only 检测，对标 openclaw 2026-09-01） */
  lastRoundHadThinking: boolean;
  /** assistant 消息"先落盘再写工具结果"的去重标记（逐轮复用同消息 ⇒ 只落一次） */
  orderFlushedMessageId: string | null;
  /**
   * O2-4（2026-09-24）：下一轮 reason 的正文是否**取代**已下发正文（续接/重试轮）。
   * 由 `onIncompleteTurn` 注入回捞指令时置位，`_streamLlm` 首个正文 delta 消费并清零。
   */
  supersedeNextRoundText: boolean;
  /** 不完整回合重试计数（初值/重置同源 `INITIAL_INCOMPLETE_RETRIES`，防漏项） */
  incompleteRetries: IncompleteRetries;
  /** P1-1②（2026-09-28）：终稿校验回喂是否已用掉（每 run 至多 1 次，启发式只给一次机会） */
  outputValidationRetried: boolean;
  /** R5（2026-12-08）：结论-证据绑定回喂是否已用掉（每 run 至多 1 次） */
  evidenceBindingRetried: boolean;
  /** 二期 F2-0/F2-2：因外部拦停（超时）而未执行的 tool_calls 数量（0 = 无） */
  droppedToolCallsAtStop: number;
  /** 二期 F2-3：终止副作用（落 Goal）幂等守卫（`finalize()` 每轮至少被调用 2 次） */
  terminalSettled: boolean;
  /** 循环起点（`shouldContinue` 的会话总时长判据；run 级复位时更新） */
  loopStartedAt: number;
  /** 二期 F3-1：终止副作用的 pending promise（供轮次边界 await 观测） */
  terminalSettle: Promise<void> | null;
  /** 截断续接重试的 maxTokens 放大标记（下一轮 reason 放大到 base×4，封顶 64K） */
  boostNextReasonMaxTokens: boolean;
  /** R4（2026-09-16）：任务硬收敛 steering 是否已注入（每会话仅 1 次） */
  convergeSteeringPrompted: boolean;
  /** R3（2026-12-08）：中期结论 steering 是否已注入（预算 60%，每会话仅 1 次） */
  midtermConclusionPrompted: boolean;
  /** 最后一次预算耗尽的事实（`resolveTerminationOutput()` 的 `budget_exhausted` 分支据此出文案） */
  lastBudgetExhausted?: { kind: 'loop' | 'daily'; suspended: boolean };
}

/** 新建一份 run 级标记（每次 `new ReActToolLoop` 调用；复位走钩子的逐项归零） */
export function createLoopRunFlags(): LoopRunFlags {
  return {
    lastLayerCompactAt: 0,
    lastRoundHadThinking: false,
    orderFlushedMessageId: null,
    supersedeNextRoundText: false,
    incompleteRetries: { ...INITIAL_INCOMPLETE_RETRIES },
    outputValidationRetried: false,
    evidenceBindingRetried: false,
    droppedToolCallsAtStop: 0,
    terminalSettled: false,
    loopStartedAt: Date.now(),
    terminalSettle: null,
    boostNextReasonMaxTokens: false,
    convergeSteeringPrompted: false,
    midtermConclusionPrompted: false,
  };
}

/**
 * 宿主装配的**唯一依赖面**：实例引用（run 期内可变）+ 少数委派（薄闭包）。
 *
 * 除委派外的字段一律**按引用传递**，宿主在自己的字段位上读到的始终是当前值
 * （与 `toolResultPostProcess` / `streamingLlm` / `toolTurnBudget` 的注入形态一致）。
 */
export interface ToolLoopHostPorts {
  ctx: ToolLoopContext;
  input: ToolLoopInput;
  loopState: ReActToolLoopState;
  config: { maxIterations: number };
  state: ReActState;
  flags: LoopRunFlags;
  consts: ToolLoopHookConsts;
  /** 构造期快照：会话起点（总时长判据） */
  startedAt: number;
  maxTotalDurationMs: number;
  heartbeatMs: number;
  maxWaitMs: number;
  pathGuard: ToolActHost['pathGuard'];
  gateTier?: GateTier;
  negotiationState: NegotiationState | null;
  streamingLlm: StreamingLlm;
  toolResultPostProcess: ToolResultPostProcess;
  readReuse: ReadReuseCache;
  toolTurnBudget: ToolTurnBudget;
  toolCallCorrection: ToolCallCorrection;
  getTerminationReason(): TerminationReason;
  getForceConvergeReason(): string | undefined;
  getSupersededConvergeReasons(): string[];
  isCompactionStalled(): boolean;
  resolveDynamicMaxIterations(): ReturnType<
    ToolLoopHookHost['resolveDynamicMaxIterations']
  >;
  queueSteering(text: string, source: SteeringSource): void;
  pushSteering(text: string, source: 'validation'): void;
  /** 落 Goal 执行体（**经宿主方法**转发：实例级替身/诊断仍可观测副作用次数） */
  settleGoalForTurnNow(reason: GoalTurnReason): Promise<void>;
  mapTerminationToGoalReason(reason: TerminationReason): GoalTurnReason | null;
  emitProjection(message: Message): void;
}

/** 四个外移主体的宿主依赖（同一 `ports` 一次装配，调用方按需取用） */
export interface ToolLoopHosts {
  hooks: ToolLoopHookHost;
  reason: ToolReasonHost;
  act: ToolActHost;
  termination: ToolLoopTerminationHost;
}

/**
 * 交互登记面（U-22/S1 外移的薄层，L2 迁出 `ReActToolLoop` 私有方法）。
 *
 * 三处宿主端口同源：判据（是否仍有挂起交互）、登记（提问 + 记账）、依赖（挂起原语入参），
 * 全部由 `ctx` / `streamingLlm` / 两个超时参数派生 ⇒ 不再需要宿主逐项转发。
 */
function interactionFace(ports: ToolLoopHostPorts): {
  hasPendingInteraction(): boolean;
  registerInteraction(tc: ToolCallEntry): {
    questionData: QuestionData;
    promise: Promise<string[]>;
  };
  interactionDeps(): AgentInteractionDeps;
} {
  /** U-22/S1：交互链路依赖（每次调用重建，全部为轻量引用） */
  const interactionDeps = (): AgentInteractionDeps => ({
    sessionId: ports.ctx.session.id,
    pendingInteractions: ports.ctx.pendingInteractions,
    abortSignal: ports.ctx.abortSignal,
    heartbeatMs: ports.heartbeatMs,
    maxWaitMs: ports.maxWaitMs,
    appendStreamEvent: ports.ctx.appendStreamEvent,
    // S2（2026-12-11）：提问落盘口径由宿主注入（工具轮 messageId + 吞异常在 StreamingLlm 内）
    persistQuestion: (data) =>
      ports.streamingLlm.appendStreamEvent('assistant/question', data),
  });
  return {
    /** S4：该会话是否仍有未过期的挂起交互（顺带清除过期条目） */
    hasPendingInteraction: () =>
      hasActivePendingInteraction(
        ports.ctx.pendingInteractions,
        ports.ctx.session.id
      ),
    /** 注册 pendingInteraction（U-22/S1 外移；实现在 `./agentInteraction`） */
    registerInteraction: (tc) => {
      // B7：demand 会话唯一一次问询在此记账（此后转自动代答）
      noteDemandAsk(ports.ctx.session);
      return registerInteraction(
        tc.id ?? '',
        tc.input as Record<string, unknown>,
        interactionDeps()
      );
    },
    interactionDeps,
  };
}

/** 装配四个宿主（每次调用重建：快照字段在**调用时**取值，跨 run 复位后读到最新值） */
export function buildToolLoopHosts(ports: ToolLoopHostPorts): ToolLoopHosts {
  const { ctx, flags, loopState, config, state } = ports;
  const interaction = interactionFace(ports);

  const hooks: ToolLoopHookHost = {
    ctx,
    // #2823：seeded 工具直通轮（A-path 直接执行工具、不调 LLM）
    isSeededToolRound:
      loopState.toolTurnCount === 0 &&
      ports.input.needsInitialLlmCall === false &&
      Array.isArray(ports.input.currentToolCalls) &&
      ports.input.currentToolCalls.length > 0,
    loopState,
    config,
    consts: ports.consts,
    getPhase: () => state.phase,
    setPhase: (phase) => {
      state.phase = phase as ReActState['phase'];
    },
    isCompactionStalled: () => ports.isCompactionStalled(),
    getConvergeSteeringPrompted: () => flags.convergeSteeringPrompted,
    setConvergeSteeringPrompted: (value) => {
      flags.convergeSteeringPrompted = value;
    },
    getMidtermConclusionPrompted: () => flags.midtermConclusionPrompted,
    setMidtermConclusionPrompted: (value) => {
      flags.midtermConclusionPrompted = value;
    },
    getLastLayerCompactAt: () => flags.lastLayerCompactAt,
    setLastLayerCompactAt: (value) => {
      flags.lastLayerCompactAt = value;
    },
    getLastRoundHadThinking: () => flags.lastRoundHadThinking,
    setLastRoundHadThinking: (value) => {
      flags.lastRoundHadThinking = value;
    },
    getDroppedToolCallsAtStop: () => flags.droppedToolCallsAtStop,
    setDroppedToolCallsAtStop: (value) => {
      flags.droppedToolCallsAtStop = value;
    },
    incompleteRetries: flags.incompleteRetries,
    startedAt: ports.startedAt,
    maxTotalDurationMs: ports.maxTotalDurationMs,
    getForceConvergeReason: () => ports.getForceConvergeReason(),
    setBoostNextReasonMaxTokens: (value) => {
      flags.boostNextReasonMaxTokens = value;
    },
    setSupersedeNextRoundText: (value) => {
      flags.supersedeNextRoundText = value;
    },
    setTerminalSettle: (settle) => {
      flags.terminalSettle = settle;
    },
    getOutputValidationRetried: () => flags.outputValidationRetried,
    setOutputValidationRetried: (value) => {
      flags.outputValidationRetried = value;
    },
    getEvidenceBindingRetried: () => flags.evidenceBindingRetried,
    setEvidenceBindingRetried: (value) => {
      flags.evidenceBindingRetried = value;
    },
    getUnfinishedTodoCount: () =>
      ports.toolTurnBudget.getLongTaskSignal().pendingTodoCount,
    queueSteering: (text, source) => ports.queueSteering(text, source),
    pushSteering: (text, source) => ports.pushSteering(text, source),
    resolveDynamicMaxIterations: () => ports.resolveDynamicMaxIterations(),
    publishToolTurnBudget: () => ports.toolTurnBudget._publishToolTurnBudget(),
    settleGoalForTurnNow: (reason) => ports.settleGoalForTurnNow(reason),
    getLastBudgetExhausted: () => flags.lastBudgetExhausted,
    setLastBudgetExhausted: (value) => {
      flags.lastBudgetExhausted = value;
    },
    resetRunLevelReadings: () => resetRunLevelReadings(loopState),
    resetToolTurnBudget: () => ports.toolTurnBudget.resetRunState(),
    resetReadReuse: () => ports.readReuse.reset(),
    resetToolCallCorrection: () => ports.toolCallCorrection.reset(),
    resetToolResultPostProcess: () =>
      ports.toolResultPostProcess.resetRunState(),
    resetStreamingLlm: () => ports.streamingLlm.resetRunState(),
    setOrderFlushedMessageId: (id) => {
      flags.orderFlushedMessageId = id;
    },
    setTerminalSettled: (value) => {
      flags.terminalSettled = value;
    },
    setLoopStartedAt: (value) => {
      flags.loopStartedAt = value;
    },
  };

  const reason: ToolReasonHost = {
    ctx,
    loopState,
    streamingLlm: ports.streamingLlm,
    iteration: state.iteration,
    setLastRoundHadThinking: (value) => {
      flags.lastRoundHadThinking = value;
    },
    emitProjection: (message) => ports.emitProjection(message),
    setOrderFlushedMessageId: (id) => {
      flags.orderFlushedMessageId = id;
    },
  };

  const act: ToolActHost = {
    ctx,
    input: ports.input,
    loopState,
    pathGuard: ports.pathGuard,
    gateTier: ports.gateTier,
    negotiationState: ports.negotiationState,
    toolResultPostProcess: ports.toolResultPostProcess,
    readReuse: ports.readReuse,
    streamingLlm: ports.streamingLlm,
    getOrderFlushedMessageId: () => flags.orderFlushedMessageId,
    setOrderFlushedMessageId: (id) => {
      flags.orderFlushedMessageId = id;
    },
    hasPendingInteraction: () => interaction.hasPendingInteraction(),
    registerInteraction: (tc) => interaction.registerInteraction(tc),
    interactionDeps: () => interaction.interactionDeps(),
    recordPendingTodo: (todoData) =>
      ports.toolTurnBudget._recordPendingTodo(todoData),
    emitProjection: (message) => ports.emitProjection(message),
    injectRepeatCallCorrection: (calls) =>
      ports.toolCallCorrection.evaluate(calls),
    queueSteering: (text, source) => ports.queueSteering(text, source),
  };

  const termination: ToolLoopTerminationHost = {
    ctx,
    loopState,
    terminationReason: ports.getTerminationReason(),
    iteration: state.iteration,
    maxIterations: config.maxIterations,
    lastError: state.lastError,
    forceConvergeReason: ports.getForceConvergeReason(),
    supersededConvergeReasons: ports.getSupersededConvergeReasons(),
    droppedToolCallsAtStop: flags.droppedToolCallsAtStop,
    maxTotalDurationMs: ports.maxTotalDurationMs,
    loopStartedAt: flags.loopStartedAt,
    lastBudgetExhausted: flags.lastBudgetExhausted,
    isLongTaskSignal: ports.toolTurnBudget._isLongTaskSignal(),
    toolBudget: ports.toolTurnBudget.readBudget(config.maxIterations),
    isTerminalSettled: () => flags.terminalSettled,
    markTerminalSettled: () => {
      flags.terminalSettled = true;
    },
    getPendingSettle: () => flags.terminalSettle,
    setPendingSettle: (settle) => {
      flags.terminalSettle = settle;
    },
    mapTerminationToGoalReason: (reason) =>
      ports.mapTerminationToGoalReason(reason),
    settleGoalForTurnNow: (reason) => ports.settleGoalForTurnNow(reason),
  };

  return { hooks, reason, act, termination };
}

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * run 级读数 / 观测队列复位（2026-12-11，R04-001 行数拆分）
 *
 * **为什么需要**：`ReActToolLoop` 的宿主状态里有一批"本段 run 的读数"（轮次计数、完成台账、
 * 压缩计数、收尾总结、待消费 todo 队列）。生产路径每条消息新建实例
 * （`createChatAgentLoop`），它们天然从零起步；但 batch / 续跑缓存会**复用实例**，
 * 残留的值每一处都有具体后果：
 *
 * - `toolTurnCount` ⇒ `beforeReasoning` 的 `=== 0` 判据失效（用户新消息的旧任务清理被静默跳过），
 *   且与 `budgetBaseline` 相加使"任务累计消耗"把上一段重算一遍；
 * - `completedToolNames` ⇒ 纯只读判定把上一段的读类工具算进本段（长任务信号误判）；
 * - `completedToolCallIds` / `totalCompletedToolCount` ⇒ todo 证据校验可引用上一段的调用 id
 *   当"本段已验证"；
 * - `loopDetected` ⇒ `reason()` 首轮直接返回空（**零轮收尾**，日志还显示轮次耗尽）；
 * - `pendingTodos` ⇒ 新 run 的转换层吐出上一段的 todo chunk；
 * - 压缩计数 ⇒ `isCompactionStalled()` 在低占用新 run 上误判"压不动且吃紧"；
 * - `maxIterationsSummary` ⇒ 本段总结请求失败时原样复用上一段总结当收尾正文。
 *
 * 归零**不等于丢弃**：同任务续跑所需的基线由 `ToolTurnBudget._initToolTurnBudget()` 从
 * `session.metadata` 回填（判据与 todo 扩容快照同源）。
 */

/** 需要复位的可写读数（结构化最小面，避免本模块依赖宿主类） */
export interface RunLevelReadings {
  toolTurnCount: number;
  llmCallCount: number;
  completedToolNames: string[];
  totalCompletedToolCount: number;
  completedToolCallIds: string[];
  loopDetected: unknown;
  pendingTodos: unknown[];
  consecutiveCompactNoEffect: number;
  lastCompactRatio?: number;
  hasExternalFetchActivity?: boolean;
  maxIterationsSummary?: string;
  /** S4/B2：本次"连续压缩 no_effect"是否已告知过用户（同一连击只告知一次） */
  noEffectNoticeEmitted?: boolean;
  /** 上一次周期性检查点所在工具轮次（同轮重入不重复落盘） */
  lastPeriodicCheckpointTurn?: number;
  /** P0-1（issue #1816）：上一次注入计量表的工具轮次（同轮重入不重复注入） */
  lastMeterTurn?: number;
}

export function resetRunLevelReadings(state: RunLevelReadings): void {
  state.toolTurnCount = 0;
  state.llmCallCount = 0;
  state.completedToolNames = [];
  state.totalCompletedToolCount = 0;
  state.completedToolCallIds = [];
  state.loopDetected = null;
  state.pendingTodos = [];
  state.consecutiveCompactNoEffect = 0;
  state.lastCompactRatio = undefined;
  state.hasExternalFetchActivity = undefined;
  state.maxIterationsSummary = undefined;
  state.noEffectNoticeEmitted = false;
  state.lastPeriodicCheckpointTurn = undefined;
  state.lastMeterTurn = undefined;
}
