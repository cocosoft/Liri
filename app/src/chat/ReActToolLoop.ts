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
import { runToolActRound, type ToolActHost } from './toolActRound.js';
// S4（2026-12-11）：推理轮主体（LLM 调用 / 残缺重试 / 截断归因 / 助手消息投影）
import { runToolReasonRound, type ToolReasonHost } from './toolReasonRound.js';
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
// 2026-12-11：run 级读数复位外移（守 R04-001 行数上限）
import { resetRunLevelReadings } from './runLevelReset';
// 2026-11-01：工具调用纠偏（同参数重复 / 跨轮重读已读文件）外移到 manager（守 R04-001 行数）
import { ToolCallCorrection } from './manager/toolCallCorrection';
// R4（2026-12-08）：同文件未变更的读取复用（主对话链；LRO 侧已有 repeatedReads）
import { ReadReuseCache } from './readReuseCache';
// R5（2026-12-08）：终稿校验（mermaid + 结论-证据绑定）外移，守 R04-001 行数
import { toolCallArgsKey } from '@openliri/infra/utils/toolCallKey';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import type { QuestionData } from '@modules/runtime/api/CoreAPI.js';
import type { GateTier } from './services/DecisionGate';
// U-22/S1（2026-10-17）：提问/等待/结算链路外移（行为等价搬迁）
// S4（2026-12-11）：挂起点（`yield* suspendForQuestion`）随 `act()` 外移 `./toolActRound`。
import {
  emitSuspensionSettled,
  registerInteraction,
  type AgentInteractionDeps,
} from './agentInteraction';
// S4（2026-10-19）：待处理交互单槽的 TTL 自愈（判据处顺带清除过期条目）
import { hasActivePendingInteraction } from '@openliri/infra/utils/pendingInteractions';
import { noteDemandAsk } from './interactionAutoApprove';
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
  type ToolLoopTerminationHost,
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
  type ToolLoopHookHost,
} from './toolLoopHooks';
// U-22/S1（2026-10-17）：不完整回合检测外移（行为等价搬迁）
import { INITIAL_INCOMPLETE_RETRIES } from './agentIncompleteTurn';
import {
  loadNegotiationState,
  createNegotiationState,
  type NegotiationState,
} from './services/NegotiationState';

/** M1 子类自持的跨轮状态 */
interface ReActToolLoopState {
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
}

export class ReActToolLoop extends ReActLoop<
  ToolLoopInput,
  ToolLoopContext,
  Message
> {
  private ctx: ToolLoopContext;
  private input: ToolLoopInput;

  private loopState: ReActToolLoopState;

  /** 分层窗口压缩最近触发时间（2026-09-02，防抖用，最小间隔见 `agentPreReasoning.ts`） */
  private _lastLayerCompactAt = 0;
  /** 本轮 reason 是否产出 thinking（reasoning-only 检测，对标 openclaw 2026-09-01） */
  private _lastRoundHadThinking = false;
  private _orderFlushedMessageId: string | null = null; // 逐轮复用同消息 ⇒ 只落一次
  /**
   * O2-4（2026-09-24）：下一轮 reason 的正文是否**取代**已下发正文（续接/重试轮）。
   *
   * 由 `onIncompleteTurn` 在注入回捞指令时置位（该路径只处理"无 tool_calls 的不完整回合"
   * ⇒ 续接轮正文与前一轮处于**同一显示位置**，应取代而非追加）；在 `_streamLlm` 的首个
   * 正文 delta 上消费并清零（一次性）。
   */
  private _supersedeNextRoundText = false;
  /** 不完整回合重试计数（初值/重置同源 `INITIAL_INCOMPLETE_RETRIES`，防漏项） */
  private readonly _incompleteRetries = { ...INITIAL_INCOMPLETE_RETRIES };
  /**
   * P1-1②（2026-09-28）：终稿校验回喂是否已用掉（**每 run 至多 1 次**）。
   *
   * 上限 1 的理由：预检是**启发式**（见 `utils/mermaidLint.ts` 头注释，与 mermaid 真解析器判定
   * 不保证一致）⇒ 若模型按指令改了而启发式仍判不合格，再回喂就是**纯空转**（每轮多一次
   * LLM 请求）。只给一次机会，其后如实放行（用户仍看到前端 ① 的降级卡片，不会静默）。
   */
  private _outputValidationRetried = false;
  /**
   * R5（2026-12-08）：**结论-证据绑定**回喂是否已用掉（每 run 至多 1 次）。
   *
   * 触发条件见 `needsEvidenceBinding`：已做过实质工具取证（≥6 次）且终稿较长，
   * 但正文里没有任何可追溯依据（文件路径/行号、命令、事件 seq、或"未验证"标注）。
   * 只回喂一次，避免启发式误判造成循环。
   */
  private _evidenceBindingRetried = false;
  /**
   * 二期 F2-0/F2-2（2026-09-23 修复计划 §六）：本轮因**外部拦停**（超时）而未执行的
   * tool_calls 数量（0 = 无）。
   *
   * 用途：把"这批调用已被丢弃"**显式告知**（结构化日志 + 收尾文案），修复
   * "`shouldContinue` 说停、`onIncompleteTurn` 又因'有工具调用'拒收 ⇒ 无人认领、
   * 静默消失"这一**两侧判据相反**的缺陷。
   */
  private droppedToolCallsAtStop = 0;
  /**
   * 二期 F2-3（2026-09-23 修复计划 §六）：终止副作用（落 Goal）**幂等守卫**。
   *
   * `finalize()` 每轮至少被调用 2 次（`run()` 的 return 值 + `getAssistantMessage()`）
   * ⇒ 守卫从"防御性"变为"必要性"（N1）。
   */
  private _terminalSettled = false;
  private _loopStartedAt = Date.now();
  /**
   * 二期 F3-1（2026-09-23 修复计划 §六）：终止副作用（落 Goal）的 **pending promise**。
   *
   * 由 `settleTerminalState()` 记录、由 `flushTerminalSettlement()` 在轮次边界 await
   * ⇒ 落盘失败可被观测/断言（治 N4：原为 fire-and-forget，调用方无法感知）。
   */
  private _terminalSettle: Promise<void> | null = null;
  /** 截断续接重试的 maxTokens 放大标记（2026-09-03）：onIncompleteTurn truncated 分支置位，
   *  下一轮 reason 的 LLM 调用把输出预算放大到 base×4（封顶 64K），避免"重试仍被截断"空转。 */
  private _boostNextReasonMaxTokens = false;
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
    Number(process.env.REACT_LOOP_MAX_DURATION_MS) || 3 * 60 * 60 * 1000;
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
  });
  /** R4（2026-09-16）：任务硬收敛——是否已注入强制收尾 steering（每会话仅 1 次，避免反复打扰） */
  private convergeSteeringPrompted = false;
  /** R3（2026-12-08）：中期结论 steering 是否已注入（预算 60%，每会话仅 1 次） */
  private midtermConclusionPrompted = false;
  /** R4（2026-12-08）：同文件未变更时的读取复用（每 run 复位） */
  private readonly readReuse = new ReadReuseCache();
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
    getBoostNextReasonMaxTokens: () => this._boostNextReasonMaxTokens,
    setBoostNextReasonMaxTokens: (value) => {
      this._boostNextReasonMaxTokens = value;
    },
    getSupersedeNextRoundText: () => this._supersedeNextRoundText,
    setSupersedeNextRoundText: (value) => {
      this._supersedeNextRoundText = value;
    },
    getLastRoundHadThinking: () => this._lastRoundHadThinking,
    setLastRoundHadThinking: (value) => {
      this._lastRoundHadThinking = value;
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
    recordPendingTodo: (todoData) => this._recordPendingTodo(todoData),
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
    return runBudgetExhaustedHook(this.hookHost(), kind);
  }

  /**
   * 最后一次预算耗尽的事实（`onBudgetExhausted` 在 `finalize` **之前**被 await ⇒ 收尾文案
   * 一定能读到；两个来源在同一轮互斥，故只需记最后一次）。
   *
   * 用途：`resolveTerminationOutput()` 的 `budget_exhausted` 分支据此产出**与事实一致**的文案
   * —— `loop`（窗口预算，不可放行续跑）vs `daily`（日限额，已挂起 ⇒ 可放行自动续跑）。
   */
  private _lastBudgetExhausted?: {
    kind: 'loop' | 'daily';
    suspended: boolean;
  }; /**
   * 骨架 hook：每轮 reason 前（U-22/S1 外移；实现在 `./agentPreReasoning`，行为等价搬迁）。
   */
  protected override async beforeReasoning(): Promise<void> {
    return runBeforeReasoningHook(this.hookHost());
  }
  /**
   * S4（2026-12-11）：钩子宿主依赖（钩子实现已外移 `./toolLoopHooks`）。
   *
   * 每次调用重建：快照字段（`config` / `consts`）与 run 级标记的读写闭包都在**调用时**取值，
   * 保证跨 run 复位后读到的是最新值。
   */
  private hookHost(): ToolLoopHookHost {
    return {
      ctx: this.ctx,
      loopState: this.loopState,
      config: this.config,
      consts: {
        convergeWindow: ReActToolLoop.CONVERGE_WINDOW,
        layerCompactBackoffCapMs: ReActToolLoop.LAYER_COMPACT_BACKOFF_CAP_MS,
        compactSteadyRatio: ReActToolLoop.COMPACT_STEADY_RATIO,
        compactNoEffectSkipThreshold:
          ReActToolLoop.COMPACT_NO_EFFECT_SKIP_THRESHOLD,
      },
      getPhase: () => this.state.phase,
      setPhase: (phase) => {
        this.state.phase = phase as typeof this.state.phase;
      },
      isCompactionStalled: () => this.isCompactionStalled(),
      getConvergeSteeringPrompted: () => this.convergeSteeringPrompted,
      setConvergeSteeringPrompted: (value) => {
        this.convergeSteeringPrompted = value;
      },
      getMidtermConclusionPrompted: () => this.midtermConclusionPrompted,
      setMidtermConclusionPrompted: (value) => {
        this.midtermConclusionPrompted = value;
      },
      getLastLayerCompactAt: () => this._lastLayerCompactAt,
      setLastLayerCompactAt: (value) => {
        this._lastLayerCompactAt = value;
      },
      getLastRoundHadThinking: () => this._lastRoundHadThinking,
      setLastRoundHadThinking: (value) => {
        this._lastRoundHadThinking = value;
      },
      getDroppedToolCallsAtStop: () => this.droppedToolCallsAtStop,
      setDroppedToolCallsAtStop: (value) => {
        this.droppedToolCallsAtStop = value;
      },
      incompleteRetries: this._incompleteRetries,
      startedAt: this.startedAt,
      maxTotalDurationMs: ReActToolLoop.MAX_TOTAL_DURATION_MS,
      getForceConvergeReason: () => this.getForceConvergeReason(),
      setBoostNextReasonMaxTokens: (value) => {
        this._boostNextReasonMaxTokens = value;
      },
      setSupersedeNextRoundText: (value) => {
        this._supersedeNextRoundText = value;
      },
      setTerminalSettle: (settle) => {
        this._terminalSettle = settle;
      },
      getOutputValidationRetried: () => this._outputValidationRetried,
      setOutputValidationRetried: (value) => {
        this._outputValidationRetried = value;
      },
      getEvidenceBindingRetried: () => this._evidenceBindingRetried,
      setEvidenceBindingRetried: (value) => {
        this._evidenceBindingRetried = value;
      },
      getUnfinishedTodoCount: () =>
        this.toolTurnBudget.getLongTaskSignal().pendingTodoCount,
      queueSteering: (text, source) => this.queueSteering(text, source),
      pushSteering: (text, source) => {
        this.steeringQueue.push({ text, source });
      },
      resolveDynamicMaxIterations: () => this._resolveDynamicMaxIterations(),
      publishToolTurnBudget: () => this.toolTurnBudget._publishToolTurnBudget(),
      settleGoalForTurnNow: (reason) => this.settleGoalForTurnNow(reason),
      getLastBudgetExhausted: () => this._lastBudgetExhausted,
      setLastBudgetExhausted: (value) => {
        this._lastBudgetExhausted = value;
      },
      resetRunLevelReadings: () => resetRunLevelReadings(this.loopState),
      resetToolTurnBudget: () => this.toolTurnBudget.resetRunState(),
      resetReadReuse: () => this.readReuse.reset(),
      resetToolCallCorrection: () => this._toolCallCorrection.reset(),
      resetToolResultPostProcess: () =>
        this.toolResultPostProcess.resetRunState(),
      resetStreamingLlm: () => this.streamingLlm.resetRunState(),
      setOrderFlushedMessageId: (id) => {
        this._orderFlushedMessageId = id;
      },
      setTerminalSettled: (value) => {
        this._terminalSettled = value;
      },
      setLoopStartedAt: (value) => {
        this._loopStartedAt = value;
      },
    };
  } /**
   * 新任务首轮清理旧任务残留（U-22/S1 外移；实现在 `./agentPreReasoning`）。
   */
  private _sanitizeForNewTask(): void {
    runSanitizeForNewTaskHook(this.hookHost());
  }

  /** todo 登记（消费队列 + 扩容快照双写；实现见 `toolTurnBudget`） */
  private _recordPendingTodo(todoData: TodoBlockData): void {
    this.toolTurnBudget._recordPendingTodo(todoData);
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
    return yield* runToolReasonRound(_input, context, this.toolReasonHost());
  }

  /**
   * S4（2026-12-11）：推理轮的宿主依赖（`reason()` 已外移 `./toolReasonRound`）。
   * 每次调用重建；全部为实例引用或薄闭包。
   */
  private toolReasonHost(): ToolReasonHost {
    return {
      ctx: this.ctx,
      loopState: this.loopState,
      streamingLlm: this.streamingLlm,
      iteration: this.state.iteration,
      setLastRoundHadThinking: (value) => {
        this._lastRoundHadThinking = value;
      },
      emitProjection: (message) => this._emitProjection(message),
      setOrderFlushedMessageId: (id) => {
        this._orderFlushedMessageId = id;
      },
    };
  }

  protected async *act(
    calls: ToolCallEntry[],
    _context?: ToolLoopContext
  ): AsyncGenerator<ReActEvent, ActResult> {
    return yield* runToolActRound(calls, this.toolActHost());
  }

  /**
   * S4（2026-12-11）：工具轮执行的宿主依赖（`act()` 已外移 `./toolActRound`）。
   *
   * 每轮重建；全部为实例引用或薄闭包（宿主状态在 run 期内可变）⇒ 不做值拷贝，
   * 与 `toolResultPostProcess` / `streamingLlm` / `toolTurnBudget` 的注入形态一致。
   */
  private toolActHost(): ToolActHost {
    return {
      ctx: this.ctx,
      input: this.input,
      loopState: this.loopState,
      pathGuard: this.pathGuard,
      gateTier: this.gateTier,
      negotiationState: this.negotiationState,
      toolResultPostProcess: this.toolResultPostProcess,
      readReuse: this.readReuse,
      streamingLlm: this.streamingLlm,
      getOrderFlushedMessageId: () => this._orderFlushedMessageId,
      setOrderFlushedMessageId: (id) => {
        this._orderFlushedMessageId = id;
      },
      hasPendingInteraction: () => this._hasPendingInteraction(),
      registerInteraction: (tc) => this._registerInteraction(tc),
      interactionDeps: () => this.interactionDeps(),
      recordPendingTodo: (todoData) => this._recordPendingTodo(todoData),
      emitProjection: (message) => this._emitProjection(message),
      injectRepeatCallCorrection: (calls) =>
        this._injectRepeatCallCorrection(calls),
    };
  }

  protected shouldContinue(
    _input: ToolLoopInput,
    result: ReasonResult<ToolLoopContext>
  ): boolean {
    return shouldLoopContinue(this.hookHost(), result);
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
    return runMaxIterationsSummary(this.hookHost());
  }

  /** 压缩是否处于"压不动且吃紧"（判据与注释见 `./toolLoopHooks#isLoopCompactionStalled`） */
  private isCompactionStalled(): boolean {
    return isLoopCompactionStalled(this.hookHost());
  }

  /**
   * 不完整回合检测（U-22/S1 外移；实现在 `./agentIncompleteTurn`，行为等价搬迁）。
   */
  protected override async onIncompleteTurn(
    result: ReasonResult<ToolLoopContext>,
    _context?: ToolLoopContext
  ): Promise<boolean> {
    return runIncompleteTurnHook(this.hookHost(), result);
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
    return runFinalOutputValidationHook(this.hookHost(), result);
  }

  /** 下沉自 TAORLoop（2026-09-01）：steering 消息注入到工具轮对话上下文，下一轮 reason 生效 */
  protected override async onSteering(entries: SteeringEntry[]): Promise<void> {
    return runSteeringHook(this.hookHost(), entries);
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
    resetLoopRunState(this.hookHost());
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
   */
  private async settleGoalForTurnNow(reason: GoalTurnReason): Promise<void> {
    return settleGoalNow(this.ctx.session.id, reason);
  }

  /**
   * 终止原因 ⇒ 目标层原因码（U-22/S1 外移；实现在 `./terminationOutput`）。
   * S4（2026-12-11）：调用点随收尾外移 `./toolLoopTermination`，本方法保留为宿主唯一入口
   * （实例级替身 / 诊断仍可观察到该判定）。
   */
  private mapTerminationToGoalReason(
    reason: TerminationReason
  ): GoalTurnReason | null {
    return mapTerminationToGoalReason(reason);
  }

  /**
   * S4（2026-12-11）：收尾的宿主依赖（`finalize` 系列已外移 `./toolLoopTermination`）。
   *
   * 快照字段（轮次 / 终止原因 / 预算读数）在**调用时**取值 ⇒ 每次收尾重建；
   * `_terminalSettled` / `_terminalSettle` 两个幂等标记经闭包读写（跨调用保持同一实例字段）。
   */
  private terminationHost(): ToolLoopTerminationHost {
    return {
      ctx: this.ctx,
      loopState: this.loopState,
      terminationReason: this.getTerminationReason(),
      iteration: this.state.iteration,
      maxIterations: this.config.maxIterations,
      lastError: this.state.lastError,
      forceConvergeReason: this.getForceConvergeReason(),
      supersededConvergeReasons: this.getSupersededConvergeReasons(),
      droppedToolCallsAtStop: this.droppedToolCallsAtStop,
      maxTotalDurationMs: ReActToolLoop.MAX_TOTAL_DURATION_MS,
      loopStartedAt: this._loopStartedAt,
      lastBudgetExhausted: this._lastBudgetExhausted,
      isLongTaskSignal: this.toolTurnBudget._isLongTaskSignal(),
      toolBudget: this.toolTurnBudget.readBudget(this.config.maxIterations),
      isTerminalSettled: () => this._terminalSettled,
      markTerminalSettled: () => {
        this._terminalSettled = true;
      },
      getPendingSettle: () => this._terminalSettle,
      setPendingSettle: (settle) => {
        this._terminalSettle = settle;
      },
      mapTerminationToGoalReason: (reason) =>
        this.mapTerminationToGoalReason(reason),
      settleGoalForTurnNow: (reason) => this.settleGoalForTurnNow(reason),
    };
  }

  protected finalize(): Message {
    // 二期 F2-3（2026-09-23 修复计划 §六）：`finalize` = **纯投影**（可重入）+ **幂等**副作用。
    // 背景（N1）：本方法每轮**至少被调用 2 次**（`run()` 的 return 值 + `streamMessageFlow`
    // 的 `getAssistantMessage()`），而 `getAssistantMessage()` 只是转调本方法 ⇒ 它实际是
    // "带写库副作用的 getter"（D3）；原实现在 loopDetected 分支内**直接**发副作用
    // ⇒ 重复取消息会重复落 Goal、加速把目标打成 failed。
    const host = this.terminationHost();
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
    await flushLoopTerminalSettlement(this.terminationHost());
  }

  // ─── 私有辅助 ───────────────────────────────────────

  /**
   * 工具调用纠偏（P2-3 同参数重复；2026-11-01 跨轮重读已读文件）。
   *
   * 实现外移到 `./manager/toolCallCorrection`（守 R04-001 行数上限），本方法只做转发，
   * 调用点与历史行为不变。
   */
  private _injectRepeatCallCorrection(calls: ToolCallEntry[]): void {
    this._toolCallCorrection.evaluate(calls);
  }

  /**
   * G12（2026-08-23）：骨架 run() 产出的 tool_start/tool_end 事件携带工具轮消息 id，
   * 供 reactEventsToChunks 透传到 SSE chunk（前端工具轮块归属对位）。
   */
  protected override getCurrentMessageId(): string | undefined {
    return this.streamingLlm.currentMessageId();
  }

  /** S4：该会话是否仍有未过期的挂起交互（顺带清除过期条目） */
  private _hasPendingInteraction(): boolean {
    return hasActivePendingInteraction(
      this.ctx.pendingInteractions,
      this.ctx.session.id
    );
  }

  /**
   * 注册 pendingInteraction（U-22/S1 外移；实现在 `./agentInteraction`）。
   */
  private _registerInteraction(tc: ToolCallEntry): {
    questionData: QuestionData;
    promise: Promise<string[]>;
  } {
    // B7：demand 会话唯一一次问询在此记账（此后转自动代答）
    noteDemandAsk(this.ctx.session);
    return registerInteraction(
      tc.id ?? '',
      tc.input as Record<string, unknown>,
      this.interactionDeps()
    );
  }

  /** U-22/S1：交互链路依赖（每次调用重建，全部为轻量引用） */
  private interactionDeps(): AgentInteractionDeps {
    return {
      sessionId: this.ctx.session.id,
      pendingInteractions: this.ctx.pendingInteractions,
      abortSignal: this.ctx.abortSignal,
      heartbeatMs: this.heartbeatMs,
      maxWaitMs: this.maxWaitMs,
      appendStreamEvent: this.ctx.appendStreamEvent,
      // S2（2026-12-11）：提问落盘口径由宿主注入（工具轮 messageId + 吞异常在 StreamingLlm 内）
      persistQuestion: (data) =>
        this.streamingLlm.appendStreamEvent('assistant/question', data),
    };
  } /**
   * 落盘挂起结算标记（U-22/S1 外移；实现在 `./agentInteraction`）。
   */
  private async _emitSuspensionSettled(
    questionId: string,
    content: string
  ): Promise<void> {
    return emitSuspensionSettled(questionId, content, this.interactionDeps());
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
    return resolveLoopTerminationOutput(this.terminationHost()).suffix;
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
