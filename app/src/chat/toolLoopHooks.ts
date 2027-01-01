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
 * toolLoopHooks —— 工具循环的骨架钩子实现（S4 切分第 4 片）
 *
 * **来源**：`chat/ReActToolLoop.ts` 的
 * `onBudgetExhausted` / `beforeReasoning`+`preReasoningDeps` / `_sanitizeForNewTask` /
 * `onIncompleteTurn` / `onFinalOutputValidation` / `onSteering`+`_emitSteeringEvent` /
 * `resetRunState`（去掉 `super.resetRunState()` 一行）。方法体、注释、日志文案**逐字保留**，
 * 仅把宿主状态改为经 `ToolLoopHookHost` 的 getter/闭包读取（先例：`toolResultPostProcess`
 * / `streamingLlm` / `toolTurnBudget`）。
 *
 * **边界**：本模块只负责"把骨架钩子接到既有实现模块"（`agentPreReasoning` /
 * `agentIncompleteTurn` / `finalOutputValidation` / `runLevelReset`）并维护 run 级标记，
 * **不引入任何新的判定**。
 *
 * 日志 module 名仍为 `chat:reactToolLoop`（与拆分前一致，日志检索口径不变）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { feature } from '@openliri/kernel';
import { getBudgetSuspendCoordinator } from '@modules/query/budgetSuspend.js';
import type { ReasonResult } from '@modules/query';
import type { SteeringEntry } from '@modules/query';
import {
  createFragment,
  renderFragment,
  FRAGMENT_KIND_FIELD,
} from '@modules/context';
import type { LiriEvent } from '@modules/session/types/events';
import {
  INITIAL_INCOMPLETE_RETRIES,
  onIncompleteTurn,
  type IncompleteRetries,
} from './agentIncompleteTurn';
import {
  runBeforeReasoning,
  sanitizeForNewTask,
  type AgentPreReasoningDeps,
} from './agentPreReasoning';
import {
  emitValidationInjectedEvent,
  validateFinalOutput,
} from './finalOutputValidation';
import { captureMaxIterationsSummary } from './maxIterationsSummary';
import type { GoalTurnReason } from '@modules/tasks';
import type { SteeringSource } from '@modules/session/types/eventPayloads';
import type { ToolLoopContext } from './ToolLoopRunner.js';
import type { CompactionCommitHost } from './orchestrator/compactionCommit.js';

const logger = getLogger('chat:reactToolLoop');

/** 钩子所需的最小循环状态面（超集由 `ReActToolLoopState` 结构满足） */
export interface ToolLoopHookLoopState {
  messages: Record<string, unknown>[];
  toolTurnCount: number;
  totalCompletedToolCount: number;
  consecutiveCompactNoEffect: number;
  lastCompactRatio?: number;
  loopDetected: { detector: string; message: string } | null;
  maxIterationsSummary?: string;
  /** P0-1（issue #1816）：上一次注入计量表的工具轮次（同轮重入不重复注入） */
  lastMeterTurn?: number;
}

/** `ToolLoopHookHost` 的静态快照（构造期 / 每次调用时取值的部分） */
export interface ToolLoopHookConsts {
  convergeWindow: number;
  layerCompactBackoffCapMs: number;
  compactSteadyRatio: number;
  compactNoEffectSkipThreshold: number;
}

/** 工具循环钩子的宿主依赖（实例引用 + run 级标记的读写闭包） */
export interface ToolLoopHookHost {
  ctx: ToolLoopContext;
  /** #2823：seeded 工具直通轮（恢复续跑首轮，不调用 LLM） */
  isSeededToolRound: boolean;
  loopState: ToolLoopHookLoopState;
  config: { maxIterations: number };
  consts: ToolLoopHookConsts;
  getPhase(): string;
  setPhase(phase: string): void;
  isCompactionStalled(): boolean;
  getConvergeSteeringPrompted(): boolean;
  setConvergeSteeringPrompted(value: boolean): void;
  getMidtermConclusionPrompted(): boolean;
  setMidtermConclusionPrompted(value: boolean): void;
  getLastLayerCompactAt(): number;
  setLastLayerCompactAt(value: number): void;
  getLastRoundHadThinking(): boolean;
  setLastRoundHadThinking(value: boolean): void;
  getDroppedToolCallsAtStop(): number;
  setDroppedToolCallsAtStop(value: number): void;
  incompleteRetries: IncompleteRetries;
  /** 循环起点（`shouldContinue` 的会话总时长判据） */
  startedAt: number;
  maxTotalDurationMs: number;
  getForceConvergeReason(): string | undefined;
  setBoostNextReasonMaxTokens(value: boolean): void;
  setSupersedeNextRoundText(value: boolean): void;
  setTerminalSettle(settle: Promise<void> | null): void;
  getOutputValidationRetried(): boolean;
  setOutputValidationRetried(value: boolean): void;
  getEvidenceBindingRetried(): boolean;
  setEvidenceBindingRetried(value: boolean): void;
  getUnfinishedTodoCount(): number;
  queueSteering(text: string, source: SteeringSource): void;
  pushSteering(text: string, source: 'validation'): void;
  resolveDynamicMaxIterations(): ReturnType<
    AgentPreReasoningDeps['resolveDynamicMaxIterations']
  >;
  publishToolTurnBudget(): void;
  settleGoalForTurnNow(reason: GoalTurnReason): Promise<void>;
  getLastBudgetExhausted():
    | { kind: 'loop' | 'daily'; suspended: boolean }
    | undefined;
  setLastBudgetExhausted(value: {
    kind: 'loop' | 'daily';
    suspended: boolean;
  }): void;
  resetRunLevelReadings(): void;
  resetToolTurnBudget(): void;
  resetReadReuse(): void;
  resetToolCallCorrection(): void;
  resetToolResultPostProcess(): void;
  resetStreamingLlm(): void;
  setOrderFlushedMessageId(id: string | null): void;
  setTerminalSettled(value: boolean): void;
  setLoopStartedAt(value: number): void;
}

/**
 * Task 5（债二-预算挂起续跑）：日预算耗尽 ⇒ 落流式挂起检查点 + 登记协调器。
 *
 * 只处理 `kind === 'daily'`：`'loop'` 是**上下文窗口**预算（`createStreamBudget`），
 * 与日预算放行（relief）正交 ⇒ 挂起它并无"续跑"语义（放行也不能解除窗口预算）。
 * 整体由 `BUDGET_SUSPEND_RESUME`（**默认开**）门控 ⇒ 关时零行为变更（直接 return）。
 */
export async function runBudgetExhaustedHook(
  host: ToolLoopHookHost,
  kind: 'loop' | 'daily'
): Promise<void> {
  // 2026-10-16（台账 `BUDGET-EXHAUSTED-TERMINATION-COPY`）：**先记事实**，供收尾文案区分
  // 两种预算与"是否已成功挂起" —— 修「文案与事实脱节」：原实现对 `'loop'`（窗口预算）与
  // `'daily'`（日限额，且可能已挂起可续跑）**共用同一句**「已达到本轮 token 预算上限，
  // 工具链提前终止」，既名不副实（窗口阈值不是"预算"）又不给可执行出路。
  host.setLastBudgetExhausted({ kind, suspended: false });

  if (!feature('BUDGET_SUSPEND_RESUME')) return;
  if (kind !== 'daily') return;

  const { ctx } = host;
  const sessionId = ctx.session.id;
  const reason = 'daily_budget_exhausted';
  try {
    // Task 5 Fix round 1：`suspend` 为必填端口（编译期锁定接线）。挂起事实源 = 检查点 ⇒
    // **仅在拿到有效 `checkpoint.id` 后**才登记；否则会记成"已挂起但无检查点"的幽灵态。
    const checkpoint = (await ctx.streamingCheckpoint.suspend(reason)) as
      | { id?: string }
      | undefined;
    if (!checkpoint?.id) {
      logger.warn('reactToolLoop:budget_suspend_no_checkpoint', {
        sessionId,
        reason,
      });
      return;
    }
    getBudgetSuspendCoordinator().suspend({
      sessionId,
      chain: 'stream',
      checkpointRef: checkpoint.id,
      reason,
    });
    // **登记成功**才算"已挂起"（文案据此承诺"放行后自动续跑"；未登记不得承诺）
    host.setLastBudgetExhausted({ kind, suspended: true });
  } catch (error) {
    // 挂起落盘失败不阻塞既有收尾（相位/finalize 语义不变）
    logger.warn('reactToolLoop:budget_suspend_failed', {
      sessionId,
      error: String(error),
    });
  }
}

/** U-22/S1：reason 前钩子依赖（每次调用重建，全部为轻量引用/闭包） */
export function buildPreReasoningDeps(
  host: ToolLoopHookHost
): AgentPreReasoningDeps {
  const { ctx } = host;
  const appendStreamEvent = ctx.appendStreamEvent;
  const compactionCommitHost: CompactionCommitHost | undefined =
    appendStreamEvent
      ? {
          appendStreamEvent: (sid: string, event) =>
            appendStreamEvent(
              sid,
              event as Parameters<typeof appendStreamEvent>[1]
            ),
          ...(ctx.replaceSessionMessages
            ? { replaceSessionMessages: ctx.replaceSessionMessages }
            : {}),
          ...(ctx.persistSessionMetadata
            ? { persistSessionMetadata: ctx.persistSessionMetadata }
            : {}),
          memoryManager: ctx.memoryManager ?? null,
          ...(ctx.rollupSessionSummaryToLongTerm
            ? {
                rollupSessionSummaryToLongTerm:
                  ctx.rollupSessionSummaryToLongTerm,
              }
            : {}),
        }
      : undefined;
  return {
    sessionId: ctx.session.id,
    loopState: host.loopState,
    config: host.config,
    session: ctx.session,
    saveCheckpointWithData: ctx.checkpointService.saveCheckpointWithData.bind(
      ctx.checkpointService
    ) as unknown as AgentPreReasoningDeps['saveCheckpointWithData'],
    estimateMessagesTokens: (messages) =>
      ctx.estimateMessagesTokens(
        messages as Parameters<typeof ctx.estimateMessagesTokens>[0]
      ),
    checkBeforeRequest: (messages, model) =>
      ctx.unifiedTracker.checkBeforeRequest(
        messages,
        model
      ) as unknown as ReturnType<AgentPreReasoningDeps['checkBeforeRequest']>,
    options: ctx.options,
    queueSteering: (text, source) => host.queueSteering(text, source),
    resolveDynamicMaxIterations: () => host.resolveDynamicMaxIterations(),
    publishToolTurnBudget: () => host.publishToolTurnBudget(),
    isConvergeSteeringPrompted: () => host.getConvergeSteeringPrompted(),
    setConvergeSteeringPrompted: (value) => {
      host.setConvergeSteeringPrompted(value);
    },
    // R3（2026-12-08）：预算 60% 的中期结论（与 converge 同属"每会话 1 次"）
    isMidtermConclusionPrompted: () => host.getMidtermConclusionPrompted(),
    setMidtermConclusionPrompted: (value) => {
      host.setMidtermConclusionPrompted(value);
    },
    getLastLayerCompactAt: () => host.getLastLayerCompactAt(),
    setLastLayerCompactAt: (value) => {
      host.setLastLayerCompactAt(value);
    },
    appendStreamEvent: ctx.appendStreamEvent,
    // P0-1（issue #1816）：计量表耗时以循环起点为准
    startedAt: host.startedAt,
    // P0-2（issue #1817）：模型主动压缩的提交宿主 / 落盘前 flush
    compactionCommitHost,
    flushPendingPersists: ctx.flushPendingPersists,
    skipContextGuards: host.isSeededToolRound,
    consts: {
      convergeWindow: host.consts.convergeWindow,
      layerCompactBackoffCapMs: host.consts.layerCompactBackoffCapMs,
      compactSteadyRatio: host.consts.compactSteadyRatio,
      compactNoEffectSkipThreshold: host.consts.compactNoEffectSkipThreshold,
    },
  };
}

/** 骨架 hook：每轮 reason 前（U-22/S1 外移；实现在 `./agentPreReasoning`，行为等价搬迁）。 */
export async function runBeforeReasoningHook(
  host: ToolLoopHookHost
): Promise<void> {
  return runBeforeReasoning(buildPreReasoningDeps(host));
}

/** 新任务首轮清理旧任务残留（U-22/S1 外移；实现在 `./agentPreReasoning`）。 */
export function runSanitizeForNewTaskHook(host: ToolLoopHookHost): void {
  sanitizeForNewTask(buildPreReasoningDeps(host));
}

/** 不完整回合检测（U-22/S1 外移；实现在 `./agentIncompleteTurn`，行为等价搬迁）。 */
export async function runIncompleteTurnHook(
  host: ToolLoopHookHost,
  result: ReasonResult<ToolLoopContext>
): Promise<boolean> {
  const { ctx } = host;
  return onIncompleteTurn(result, {
    sessionId: ctx.session.id,
    phase: host.getPhase(),
    droppedToolCallsAtStop: host.getDroppedToolCallsAtStop(),
    lastRoundHadThinking: host.getLastRoundHadThinking(),
    convergeSteeringPrompted: host.getConvergeSteeringPrompted(),
    compactionStalled: host.isCompactionStalled(),
    consecutiveCompactNoEffect: host.loopState.consecutiveCompactNoEffect,
    lastCompactRatio: host.loopState.lastCompactRatio,
    getUnfinishedTodoCount: () => host.getUnfinishedTodoCount(),
    setPhaseTodoUnfinished: () => host.setPhase('todo_unfinished'),
    messages: host.loopState.messages,
    setTerminalSettle: (promise) => {
      host.setTerminalSettle(promise);
    },
    settleGoalForTurnNow: (reason) => host.settleGoalForTurnNow(reason),
    incompleteRetries: host.incompleteRetries,
    setBoostNextReasonMaxTokens: (value) => {
      host.setBoostNextReasonMaxTokens(value);
    },
    setSupersedeNextRoundText: (value) => {
      host.setSupersedeNextRoundText(value);
    },
    setPhaseCompactionFailed: () => {
      host.setPhase('compaction_failed');
    },
    // N-13（2026-11-06）：截断续接额度用尽 ⇒ 专门相位（收尾可见"输出预算被推理耗尽"）
    setPhaseOutputBudgetExhausted: () => {
      host.setPhase('output_budget_exhausted');
    },
  });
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
export async function runFinalOutputValidationHook(
  host: ToolLoopHookHost,
  result: ReasonResult<ToolLoopContext>
): Promise<boolean> {
  const { ctx } = host;
  const outcome = await validateFinalOutput(
    {
      text: result.text ?? '',
      toolCallCount: result.toolCalls.length,
      completedToolCalls: host.loopState.totalCompletedToolCount,
      outputValidationRetried: host.getOutputValidationRetried(),
      evidenceBindingRetried: host.getEvidenceBindingRetried(),
    },
    {
      markOutputValidationRetried: () => {
        host.setOutputValidationRetried(true);
      },
      markEvidenceBindingRetried: () => {
        host.setEvidenceBindingRetried(true);
      },
      emitValidationInjected: (kind, issues, text) =>
        emitValidationInjectedEvent({
          sessionId: ctx.session.id,
          appendStreamEvent: ctx.appendStreamEvent,
          kind,
          issues,
          text,
        }),
      // 经既有 steering 通道注入：下一轮 reason 前由 `onSteering` 消费为 `[STEERING] …`
      pushSteering: (text) => host.pushSteering(text, 'validation'),
      // 与 O2-4 同款：修正轮正文**取代**原稿（避免两版并存于同一回复）
      supersedeNextRoundText: () => {
        host.setSupersedeNextRoundText(true);
      },
    }
  );
  if (!outcome.retried) return false;
  logger.warn('reactToolLoop:final_output_validation_retry', {
    sessionId: ctx.session.id,
    kind: outcome.kind,
    issueCount: outcome.issueCount,
    textLength: (result.text ?? '').length,
  });
  return true;
}

/** 下沉自 TAORLoop（2026-09-01）：steering 消息注入到工具轮对话上下文，下一轮 reason 生效 */
export async function runSteeringHook(
  host: ToolLoopHookHost,
  entries: SteeringEntry[]
): Promise<void> {
  for (const entry of entries) {
    // §1.6（2026-10-08 红线审计修复）：**先落盘、再注入** —— steering 是模型可见输入，
    // 修复前只落 logger ⇒ 会话结束后无法从事件日志重建"模型当时看到了哪段 steering"。
    await emitSteeringEvent(host, entry);
    // B3-2（2026-09-23）：片段类型化 —— `[STEERING] ` 由 `kind:'steering'` 给出，
    // 渲染唯一走 `renderFragment()`（拼接结果与迁移前**逐字一致**）。
    // 同时写入结构化标记 `FRAGMENT_KIND_FIELD`：供 `_sanitizeForNewTask` 按标记判别残留（CS02）。
    host.loopState.messages.push({
      role: 'user',
      content: renderFragment(
        createFragment({ kind: 'steering', text: entry.text })
      ),
      [FRAGMENT_KIND_FIELD]: 'steering',
    } as Record<string, unknown>);
  }
  logger.info('reactToolLoop:steering_injected', {
    sessionId: host.ctx.session.id,
    count: entries.length,
    toolTurn: host.loopState.toolTurnCount,
  });
}

/**
 * §1.6：落一条 `context/steering`（"模型可见 ⇔ 已落盘"的持久化凭证）。
 *
 * `seq: 0` ⇒ 由 `EventLogStorage.append` 在 mutex 内原子分配（P3-7a 约定，与
 * `_emitValidationInjected` 同款）。观测面能力缺失（单测替身未装配）⇒ **如实不落**
 * （不伪造，CS04）；落盘失败**不阻断注入**（属观测面，CS03）。
 */
async function emitSteeringEvent(
  host: ToolLoopHookHost,
  entry: SteeringEntry
): Promise<void> {
  const { appendStreamEvent } = host.ctx;
  if (!appendStreamEvent) return;
  const severity =
    entry.severity ??
    (entry.source === 'user'
      ? 'info'
      : entry.source === 'orchestrator' || entry.source === 'validation'
        ? 'warn'
        : 'info');
  const falsifyCondition =
    entry.falsifyCondition ??
    '若当前工具结果/用户指令已证明该提示前提不成立（原因已变化或被用户明确覆盖），可忽略本提示。';
  const event: LiriEvent<'context/steering'> = {
    type: 'context/steering',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: host.ctx.session.id,
    data: {
      text: entry.text,
      source: entry.source,
      severity,
      falsifyCondition,
    },
  };
  try {
    await appendStreamEvent(host.ctx.session.id, event);
  } catch {
    // @ignore-catch — 事件落盘属观测面，失败不得中断 steering 注入（CS03）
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
 * 调用方（宿主 `resetRunState`）负责先调 `super.resetRunState()`。
 */
export function resetLoopRunState(host: ToolLoopHookHost): void {
  // 2026-12-11：run 级读数 / 观测队列全部归零（逐项残留后果见 `./runLevelReset` 头注）。
  // 归零不等于丢弃 —— 同任务续跑的基线由 `_initToolTurnBudget()` 从 metadata 回填。
  host.resetRunLevelReadings();
  // 收敛 / 中期结论提示是"每个预算窗口一次"：窗口随 run 重建 ⇒ 标记也必须重建，
  // 残留会让新一段**永不**获得软提示而被直接硬收尾（INV-EC-A5：先纠偏、后收尾）。
  host.setConvergeSteeringPrompted(false);
  host.setMidtermConclusionPrompted(false);
  // 分层窗口压缩节流时间戳 / 上一轮 thinking 标记同属 run 级
  host.setLastLayerCompactAt(0);
  host.setLastRoundHadThinking(false);
  Object.assign(host.incompleteRetries, INITIAL_INCOMPLETE_RETRIES);
  host.setDroppedToolCallsAtStop(0);
  host.setTerminalSettled(false);
  host.setTerminalSettle(null);
  host.setLoopStartedAt(Date.now());
  // 缺陷 C（2026-09-25）：扩容快照随 run 归零（`pendingTodos` 队列本身由消费侧自然清空，
  // 无需在此处理）。**归零不等于丢弃**：若本次 run 是**同任务续跑**，紧随其后的
  // `_initTodoExpansion()` 会从 `session.metadata.todoExpansion` 回填（口径与预算基线同源）
  // —— 否则续段（新实例）的 todo 扩容恒为 0。
  // 跨 run 预算基线随 run 归零（随后由 `_initToolTurnBudget()` 按本次 run 的语义重新回填：
  // 系统续跑继承 / 用户消息清零）—— 防复用实例携带上一段基线
  host.resetToolTurnBudget();
  // O2-4：正文取代标记随 run 归零（一次性语义，禁止跨 run 残留误清正文）
  host.setSupersedeNextRoundText(false);
  host.setOrderFlushedMessageId(null);
  // P1-1②（2026-09-28）：终稿校验回喂配额随 run 归零（"每 run 至多 1 次"，
  // 与 `_incompleteRetries` 同批——否则第二次坏图直接放行）
  host.setOutputValidationRetried(false);
  // R5（2026-12-08）：证据绑定回喂配额随 run 归零
  host.setEvidenceBindingRetried(false);
  // R4（2026-12-08）：读取复用缓存随 run 归零（跨 run 不假定文件未变）
  host.resetReadReuse();
  // 工具调用纠偏的"相邻两轮"签名与已读台账随 run 归零（残留会在新一段首轮误报重复）
  host.resetToolCallCorrection();
  // 重读/重复产出守卫台账与 LLM 错误恢复的单次守卫同属 run 级（残留会让新一段
  // 首轮即被判"反复读取"并强制收敛，或让可恢复错误直接上抛），见两处实现注释。
  host.resetToolResultPostProcess();
  host.resetStreamingLlm();
}

/**
 * 骨架 `shouldContinue`：循环检测触发 / 会话总时长超限 / 仍有工具调用。
 *
 * 观察点修复（2026-08-26）：会话级总时长上限——300 轮 × 每轮 LLM 可达数小时，
 * 防极端长任务资源占用。env REACT_LOOP_MAX_DURATION_MS 可覆盖，默认 3 小时。
 */
export function shouldLoopContinue(
  host: ToolLoopHookHost,
  result: { toolCalls: unknown[] }
): boolean {
  // 4. 循环检测触发后停止
  if (host.loopState.loopDetected) return false;
  if (Date.now() - host.startedAt > host.maxTotalDurationMs) {
    const durationMs = Date.now() - host.startedAt;
    // 二期 F2-2（2026-09-23 修复计划 §六）：**超时必须显式终止**。此前该支只
    // `return false` 且不置任何相位 ⇒ ① 经 getTerminationReason() 被折叠成
    // 'completed'（伪装"正常完成"）；② 已产出的 tool_calls **被静默丢弃**
    // （本支短路了下面 `toolCalls.length > 0` 判据，而救援入口 onIncompleteTurn
    // 又因"有工具调用"拒收 ⇒ 两处判据相反、无人认领）。
    host.setPhase('timeout');
    host.setDroppedToolCallsAtStop(result.toolCalls.length);
    logger.warn('reactToolLoop:max_total_duration_reached', {
      sessionId: host.ctx.session.id,
      durationMs,
      maxMs: host.maxTotalDurationMs,
      droppedToolCalls: result.toolCalls.length,
    });
    return false;
  }
  return result.toolCalls.length > 0;
}

/**
 * 压缩是否处于"**压不动且吃紧**"（2026-09-22，"压缩失败暂停续接"判据）。
 *
 * - **压不动**：`consecutiveCompactNoEffect` 达 `COMPACT_NO_EFFECT_SKIP_THRESHOLD`
 *   （与"低占用稳态跳过"共用同一计数 ⇒ 不引入第二套阈值，避免两处口径漂移）；
 * - **且吃紧**：最近一次实测占用比 `lastCompactRatio ≥ COMPACT_STEADY_RATIO`。
 *
 * **两个条件缺一不可**：只看计数会误伤"低占用会话里输出被 `max_tokens` 截断"
 * 这种**该照常续接**的情形 —— 低占用时压缩被稳态跳过（计数不再清零而保持 ≥ 阈值），
 * 但此时上下文有余量，放大输出预算重发正是正确处置。
 */
export function isLoopCompactionStalled(host: ToolLoopHookHost): boolean {
  return (
    (host.loopState.consecutiveCompactNoEffect ?? 0) >=
      host.consts.compactNoEffectSkipThreshold &&
    (host.loopState.lastCompactRatio ?? 0) >= host.consts.compactSteadyRatio
  );
}

/**
 * 对标 hermes（2026-09-01）：达最大轮次时做一次不带 tools 的总结请求生成收尾总结。
 * 失败/超时不阻塞收尾（回退为 finalize 默认提示，CS03）。
 * P2（2026-09-01）：不再因"无正文输出"跳过总结——模型 30 轮都在调工具时
 * assistantMessage.content 为空，正是最需要交代的场景（否则用户只见停摆）；
 * 总结指令要求结构化交代（已完成/剩余/最小续跑方案），满足"轮次超限应换省轮次方案继续"的期望。
 * 2026-12-11：请求构造外移到 `./maxIterationsSummary`（守 R04-001 行数）。
 */
export async function runMaxIterationsSummary(
  host: ToolLoopHookHost
): Promise<void> {
  try {
    const summary = await captureMaxIterationsSummary({
      messages: host.loopState.messages,
      forceConvergeReason: host.getForceConvergeReason(),
      maxIterations: host.config.maxIterations,
      sessionId: host.ctx.session.id,
      send: (messages) =>
        host.ctx.activeClient.sendMessage(messages, {
          ...host.ctx.options,
          tools: undefined, // 不带 tools：仅总结已完成工作，不再触发工具调用
        }),
    });
    // 2026-12-11：**无条件覆盖**——旧实现 `if (summary)` 在本次总结失败时保留上一次 run 的
    // 总结（`resetRunState()` 又没清），复用实例会把旧总结当成本次收尾正文。
    host.loopState.maxIterationsSummary = summary;
  } catch (err) {
    logger.warn('reactToolLoop:max_iterations_summary_failed', {
      sessionId: host.ctx.session.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
