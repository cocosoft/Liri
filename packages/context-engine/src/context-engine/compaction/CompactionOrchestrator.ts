/**
 * CompactionOrchestrator — 压缩编排器（Phase 5 集成回线）
 *
 * 串联 UnifiedTokenTracker 评估 → MicroCompactionEngine / SnipEngine / LLM Full
 * 注入 CompactionHooks 生命周期 + CompactionMetrics 追踪
 *
 * 管线（C7 收敛 2026-08-30：评估统一走 UnifiedTokenTracker.checkBeforeRequest）：
 *   1. UnifiedTokenTracker.checkBeforeRequest() → skip / warn / trigger
 *   2. skip → 返回原消息
 *   3. warn → 尝试 Tier 1（Micro），无效则 Tier 2（Snip）
 *   4. trigger → 执行 Tier 2（Snip），无效则 Tier 3（LLM Full）
 *   5. 每次压缩前后调用 hookRegistry + compactionMetricsTracker
 *
 * ── 边界声明（2026-09-28，与「两套压缩核查」结论配套） ──
 *
 * 本模块是**对话轮级（自动）**压缩：只被**对话请求路径**调用 ——
 * `chat/pipeline/StreamPipeline`、`chat/orchestrator/streamMessageFlow` / `sendMessageFlow`、
 * `chat/ReActToolLoop`（工具轮内）、`query/QueryEngine`（`compactIfNeeded`）。
 *
 * 仓内另有 **会话级**压缩 [`compaction/`](../../compaction)（门面 `AutoCompactService`），
 * 它只在 **`/compact` 命令 / HTTP 压缩端点 / 会话生命周期边界**（`SessionGateway` / `SessionManager`
 * 的 `beforeCompact`）触发 ⇒ 两者是**分工，不是双轨**（完整核查表见
 * `.trae/specs/compaction-duplicate-subsystems.md` §7）。
 *
 * ⚠️ 改动任一侧前请先读该 §7 —— 避免把"**两道闸**"误判为重复实现而做无谓合并。
 */
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import { estimateMessagesTokens } from '@openliri/token-budget/tokenizer/TokenEstimator';
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  type CompactionDecision,
  evaluateCompactionFallback,
} from '@openliri/token-budget/compactionDecision';
import { applyMicroCompaction } from './MicroCompactionEngine';
import { snipMessages } from './SnipEngine';
import {
  ensureTrailingUserMessage,
  collectToolCallIds,
  collectToolResultIds,
  stripUnpairedToolResults,
  stripUnpairedToolCalls,
  // R6（2026-09-21）：请求侧严格配对（Tier3 折叠批 400 的根因修复）
  sanitizeToolCallPairs,
} from './toolPairIntegrity';
import { hookRegistry } from '../hooks/CompactionHooks';
import { compactionMetricsTracker } from './CompactionMetrics';
// M5（2026-10-06）：压缩后关键实体保留度探针（纯函数；仅 Tier 3 折叠区口径、仅告警）
import {
  measureRetention,
  mergeRetention,
  DEFAULT_RETENTION_WARN_RATIO,
  DEFAULT_RETENTION_REJECT_RATIO,
  type RetentionResult,
} from './retentionProbe';
// P1-2（2026-11-04）：低保留时用**结构化事实**兜底（路径/命令；确定性抽取，无 LLM）
import {
  extractStructuredFacts,
  renderStructuredFactsBlock,
} from './structuredFacts';
// P1-2（2026-11-04）：tier3 超时编排（主超时 → abort → 收敛宽限；保留已完成折叠）
import { runTier3WithTimeout } from './tier3Timeout';
// 2026-11-08：结果/失败归因类型下沉为纯类型 leaf（避免 ↔ tier3Timeout 循环）
import {
  COMPACTION_REQUEST_OUTCOME,
  isCompactionReduction,
  isEffectiveCompactionReduction,
  type CompactionFailure,
  type CompactionOutcome,
  type CompactionRequestOutcome,
  type CompactionRequestReporter,
  type CompactionSummaryEnvelope,
} from './compactionOutcome';
import { compactionLockStore } from './CompactionLockStore';
// P0-2（#1817）：模型提供交接摘要时的确定性折叠（抽到独立 leaf，控制本文件行数）
import { applyModelSummaryCompaction } from './modelSummaryCompaction';
import { archiveCompactionTrajectory } from './compactionArchive';
// G-05（2026-10-19）：剩余 USD 水位的**影子观察**（纯函数；不改压缩决策）
import { evaluateUsdWaterlineShadow } from './usdWaterlineShadow';
// 2026-10-21（外部建议 §三）：预算低水位 × Schema 熵 ⇒ 压缩升级（纯判定；默认关）
import { shouldEscalateCompaction } from './compactionEscalation';
import { feature } from '@openliri/kernel';
// 2026-12-10（P1 context 拆包）：AI 服务 / 摘要路由 / 日预算水位 / Schema 熵观测
// 原先直连 `@modules/ai` · `@modules/query` · `@modules/tools`（app/src），
// 下沉本包后改为组合根推送注入（`compactionRuntimePort.ts`）。
import { getCompactionRuntimePort } from '../compactionRuntimePort';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  enterPhase,
  exitPhase,
  currentPhase,
} from '@openliri/infra/diagnostics';
import type {
  parseCompactionSummary as ParseCompactionSummaryFn,
  renderCompactionSummary as RenderCompactionSummaryFn,
} from './StructuredCompactionPrompt';

const logger = getLogger('context:compaction:orchestrator');

// 2026-12-10（P1 context 拆包）：AI 服务改由组合根端口提供（不再动态 import `@modules/ai`）
async function getAiService() {
  return getCompactionRuntimePort().getAiService();
}

/**
 * Tier 3 LLM 压缩超时上限（毫秒），超时后保留 Tier2 结果并中断 LLM 请求。
 * 超时治理（2026-08-13 根治）：仅约束 Tier3（LLM 调用），Tier1/2 同步毫秒级不受限。
 * 历史日志显示 Tier3 实际耗时 12-21s，30s 对长摘要仍偏紧；60s 是摘要生成
 * （max_tokens=2560，5 字段 ≤1400 字）与用户等待的折中，超时由 signal 真正中断。
 */
const COMPACTION_TIMEOUT_MS = 60_000;

/**
 * P1-2（2026-11-04）：超时后等待内层**收敛**的宽限期。
 *
 * `abort` 只在批边界被检查（`runFullCompaction` 的折叠循环），因此超时瞬间内层可能
 * 正在收尾：给一小段窗口等它返回**已完成折叠**的部分结果（`applied:true`），
 * 而不是立刻丢弃、回退到 tier2。窗口极小（5s）且仍受原超时约束，不会拖长请求。
 */
const TIER3_ABORT_GRACE_MS = Math.min(5_000, COMPACTION_TIMEOUT_MS);

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：压缩收敛阈值。
 *
 * 该会话 2 小时内 161 次 trigger、150 次 Tier2 applied（只省 2%–22%）、5 次 Tier3
 * 60s 超时 ⇒ 每轮都在压缩但永远压不回预算。连续 N 次"trigger 但未应用"后进入
 * 降级冷却：冷却期内**不再调用 LLM 压缩**，由调用方直接走截断兜底，避免无限抖动。
 */
const COMPACTION_DEGRADED_AFTER_STREAK = 2;
/** 降级冷却时长：10 个 Tier3 超时周期（=10 分钟）；到期后允许重新尝试一次 */
const COMPACTION_DEGRADED_COOLDOWN_MS = COMPACTION_TIMEOUT_MS * 10;
/**
 * B19 P1-A（2026-12-15）：低收益压缩收敛阈值（同口径节省率 <5%）。
 * 连续 K 次 trigger 压缩虽 applied 但收益 <5% ⇒ 同样进入降级冷却，避免"触发→微压→再触发"抖动。
 */
const COMPACTION_LOW_SAVING_PERCENT = 5;
const COMPACTION_LOW_SAVING_STREAK = 2;

/** R1（2026-09-16）：Tier3 迭代折叠——单批折叠源 token 预算（≤约 5 倍 max_tokens=2560，单次摘要可覆盖） */
const FOLD_BATCH_SOURCE_TOKENS = 12_000;
/** R1：Tier3 单次压缩的批折叠上限（LLM 摘要调用数上限，防极端长上下文失控） */
const FOLD_MAX_ITERATIONS = 20;
/** R1（2026-09-16）：Tier3 折叠目标窗口——剩余上下文低于该 token 即停（与 ReActToolLoop 层窗口同源） */
const FOLD_TARGET_TOKENS =
  Number(getRuntimeConfig<string>('context.compaction.layerWindowTokens')) || 45_000; // 经统一出入口（R05-012），保留 || 语义

/**
 * C5（2026-11-05）：后台压缩的 CAS 冲突重试上限。
 *
 * 守卫（消息数量 / 内容指纹）失败原为"直接放弃"——用户在压缩期间发消息时本轮白跑，
 * 且下一条消息到来后又要重新压缩。改为按**最新快照**重跑一次；上限 1 次避免与
 * 持续输入互相追逐（成本 = 一次后台摘要，且下一轮本就要压缩）。
 */
const COMPACTION_BG_CAS_MAX_RETRIES = 1;

export {
  pickCompactionSummaryRoute,
  pickCompactionSummaryModel,
  type CompactionSummaryRoutePick,
} from './compactionSummaryRoute';
import { resolveCompactionSummaryModel } from './compactionSummaryRoute';

export { extractEarliestBatch } from './compactionBatch';
import { extractEarliestBatch } from './compactionBatch';

const FULL_COMPACTION_PROMPT = `你是对话压缩器。请总结以下对话，在**大幅降低 token 数**的同时保留关键上下文。

规则：
1. 保留**全部**用户个人信息、偏好与决定
2. 保留当前任务的进展与最新状态
3. 把重复往复的交流合并为简明摘要
4. 保留与当前任务仍然相关的工具调用结果
5. 只输出压缩后的对话，且**保持与原文相同的语言**

输出格式：对整段对话的简明叙述式摘要。`;

export interface CompactionContext {
  sessionId?: string;
  model: string;
  configOverride?: number;
  /** P0-2（#1817）：模型请求压缩的可选关注点（系统生成摘要时追加到摘要指令） */
  focus?: string;
}

/**
 * P1-16（2026-10-05）：Tier3 迭代折叠的**跨批 usage 累加器**。
 *
 * 迭代折叠为多次摘要调用 ⇒ 单次 usage 不代表整体；用本累加器把各批
 * `aiService.generate` 返回的 usage 逐批累加，最终写入 `CompactionSummaryEnvelope.usage`。
 * 一批都拿不到 ⇒ 各字段保持 `undefined` ⇒ 调用方**省略** `usage`（不写空壳）。
 */
export interface CompactionUsageCollector {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** 把 provider 原始 usage 累加进累加器（数值经有限性守卫；非数值视为缺失，不累加脏值）。 */
function accumulateCompactionUsage(
  collector: CompactionUsageCollector,
  usage: unknown
): void {
  if (!usage || typeof usage !== 'object') return;
  const u = usage as Record<string, unknown>;
  const add = (key: keyof CompactionUsageCollector, value: unknown): void => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    collector[key] = (collector[key] ?? 0) + value;
  };
  add('promptTokens', u.prompt_tokens ?? u.promptTokens);
  add('completionTokens', u.completion_tokens ?? u.completionTokens);
  add('totalTokens', u.total_tokens ?? u.totalTokens);
}

/**
 * 压缩结果/失败归因类型（2026-11-08 下沉至 `./compactionOutcome`）：
 * 纯类型 leaf，避免 `CompactionOrchestrator ↔ tier3Timeout` 循环（CI madge 基线 0）。
 * 下方 re-export 保持公开面不变。
 */
export type {
  CompactionFailure,
  CompactionOutcome,
  CompactionSummaryEnvelope,
} from './compactionOutcome';

/**
 * 压缩评估 tracker 的**结构面**（2026-12-10，P1 context 拆包）。
 *
 * 原以 `@modules/tokenBudget` 的 `UnifiedTokenTracker` 类作类型；本包下沉后
 * 该类经 `TokenBudgetController` 间接依赖 app（`PriceManager` / `ModelContextCache`），
 * 会让包无法独立编译 ⇒ 只声明本模块**实际使用**的两个方法，`UnifiedTokenTracker`
 * 实例在结构上直接满足（app 侧调用点零改动）。
 */
export interface CompactionTrackerLike {
  checkBeforeRequest(
    messages: readonly { role?: string; content?: string | unknown }[],
    model: string
  ): Promise<CompactionDecision>;
  recordCompaction(beforeTokens: number, afterTokens: number): void;
}

export interface CompactionOrchestratorOptions {
  /** C7 收敛：评估统一走 UnifiedTokenTracker（checkBeforeRequest），不再使用 AutoCompactionPolicy */
  tracker?: CompactionTrackerLike;
  /** R1（2026-09-16）：可选注入 AI 服务，用于端到端测试驱动折叠循环；缺省经 getAiService() 动态 import */
  aiService?: { generate: Function };
  /**
   * P2-2（2026-09-23）：请求边界上报器（可选注入）。
   *
   * **为什么要注入**：compaction 的摘要调用**也是一次请求**，必须与普通请求共用同一套
   * 请求边界事件（否则轨迹里的请求区间会"莫名断号"）。但本模块属 `context/`，**拿不到**
   * 会话事件日志（`EventLogStorage` 由 `chat/` 持有）⇒ 由 ChatManager 注入两个回调，
   * 复用 `chat/services/requestBoundary` 的唯一实现。
   *
   * **未注入 ⇒ 不产请求事件**（如无宿主直接调 `compactionOrchestrator.compact` 的场景），
   * 如实缺省而**不伪造** requestId。
   */
  requestReporter?: CompactionRequestReporter;
}

/** 请求边界/失败归因/采纳判据定义下沉 `./compactionOutcome`；re-export 保持公开面不变 */
export {
  COMPACTION_REQUEST_OUTCOME,
  isCompactionReduction,
} from './compactionOutcome';
export type {
  CompactionRequestOutcome,
  CompactionRequestReporter,
} from './compactionOutcome';

export class CompactionOrchestrator {
  /** C7 收敛：评估统一走 UnifiedTokenTracker.checkBeforeRequest（含校准因子/反抖动/消息数兜底） */
  private tracker: CompactionTrackerLike | null = null;
  /** R1（2026-09-16）：可注入 AI 服务（测试驱动折叠循环），null 时经 getAiService() 动态 import */
  private aiService: { generate: Function } | null = null;
  /** P2-2（2026-09-23）：请求边界上报器；null ⇒ 不产请求事件（如实缺省，不伪造） */
  private requestReporter: CompactionRequestReporter | null = null;
  /**
   * 2026-12-06：压缩收敛状态（按会话）。
   * - `consecutiveNoEffect`：连续 "trigger 但未应用" 次数；
   * - `degradedUntil`：降级冷却截止时间（epoch ms）。
   */
  private consecutiveNoEffect = new Map<string, number>();
  private consecutiveLowSaving = new Map<string, number>();
  private degradedUntil = new Map<string, number>();
  private degradedReason = new Map<
    string,
    'consecutive_no_effect' | 'low_saving'
  >();
  /** 2026-12-06：后台压缩单飞（同一会话已有在途任务 ⇒ 复用其 Promise，不重复启动） */
  private bgCompactionInFlight = new Map<string, Promise<boolean>>();
  /** #2694：按会话状态最后访问时间（LRU 淘汰，防长驻进程按历史会话无限累积） */
  private sessionStateLastSeen = new Map<string, number>();
  private readonly MAX_SESSION_STATE_ENTRIES = 1000;

  /**
   * #2694：清理指定会话的压缩退化/反抖动状态（会话删除/归档/重建时调用）。
   * 不影响当前在途压缩任务的执行本身，仅移除引用与状态，避免旧 degraded 状态污染重建会话。
   */
  clearSession(sessionId: string): void {
    this.consecutiveNoEffect.delete(sessionId);
    this.consecutiveLowSaving.delete(sessionId);
    this.degradedUntil.delete(sessionId);
    this.degradedReason.delete(sessionId);
    this.sessionStateLastSeen.delete(sessionId);
    this.bgCompactionInFlight.delete(sessionId);
  }

  /** #2694：仅测试/健康检查用当前按会话状态条目数 */
  getTrackedSessionStateSize(): number {
    return this.sessionStateLastSeen.size;
  }

  private touchSessionState(sessionId: string): void {
    const now = Date.now();
    if (this.sessionStateLastSeen.has(sessionId)) {
      this.sessionStateLastSeen.delete(sessionId);
    }
    this.sessionStateLastSeen.set(sessionId, now);
    while (this.sessionStateLastSeen.size > this.MAX_SESSION_STATE_ENTRIES) {
      const oldest = this.sessionStateLastSeen.keys().next().value;
      if (oldest === undefined) break;
      this.clearSession(oldest);
    }
  }

  constructor(options: CompactionOrchestratorOptions = {}) {
    this.tracker = options.tracker ?? null;
    this.aiService = options.aiService ?? null;
    this.requestReporter = options.requestReporter ?? null;
  }

  /** 设置评估 tracker（C7 收敛：ChatManager 初始化时注入其 unifiedTracker 实例） */
  setTracker(tracker: CompactionTrackerLike): void {
    this.tracker = tracker;
  }

  /**
   * P2-2：注入请求边界上报器（ChatManager 初始化时注入；与 `setTracker` 同一收敛手法：
   * 单例编排器的依赖统一由宿主注入，避免 context/ → chat/ 的模块倒挂 import）。
   */
  setRequestReporter(reporter: CompactionRequestReporter | null): void {
    this.requestReporter = reporter;
  }

  /**
   * 压缩评估统一入口（C7 收敛）：优先 UnifiedTokenTracker.checkBeforeRequest（异步协作式估算
   * + 校准因子 + 反抖动），无 tracker 时回退 evaluateCompactionFallback（纯函数兜底）。
   */
  private async evaluateCompaction(
    messages: ChatMessage[],
    ctx: CompactionContext,
    tracker?: CompactionTrackerLike
  ): Promise<CompactionDecision> {
    const active = tracker ?? this.tracker;
    if (active) {
      return active.checkBeforeRequest(messages, ctx.model);
    }
    // 无 tracker 异常兜底（正常路径 ChatManager 已注入）：纯函数评估，不参与校准/反抖动
    logger.warn(
      'compaction:evaluate_fallback — 无 UnifiedTokenTracker，使用纯函数兜底评估',
      {
        sessionId: ctx.sessionId,
        model: ctx.model,
      }
    );
    return evaluateCompactionFallback(messages, ctx.model);
  }

  /** 记录反抖动数据（C7 收敛：委托 UnifiedTokenTracker.recordCompaction） */
  private recordSaving(
    savingPercent: number,
    beforeTokens: number,
    afterTokens: number
  ): void {
    if (this.tracker) {
      this.tracker.recordCompaction(beforeTokens, afterTokens);
    } else if (savingPercent >= 10) {
      // 无 tracker 时仅记录日志（反抖动由 Unified 接管，此处无状态可写）
      logger.debug('compaction:no_tracker_saving_skipped', { savingPercent });
    }
  }

  /**
   * 执行压缩编排
   * @param options.skipTier3Sync 异步压缩模式（2026-08-14 补充落地，对应复查
   *   "三处调用点仍同步 await" 的剩余项）：发送路径不阻塞等待 Tier3（LLM 摘要），
   *   仅同步执行 Tier1/2（毫秒级），Tier3 由调用方发送后经 compactSessionInBackground
   *   后台执行写回会话（下一轮生效）。
   * @param options.preEvaluated 调用方已评估的决策（2026-08-19 TRAE 式回合开始预压缩）：
   *   传入时跳过内部二次同步评估——预评估走协作式异步估算（evaluateAsync），避免大历史
   *   同步估算阻塞事件循环。调用方须保证 preEvaluated 与 messages 对应同一份消息。
   * @returns 压缩后的消息，以及是否应用了压缩
   */
  async compact(
    messages: ChatMessage[],
    ctx: CompactionContext,
    options?: {
      skipTier3Sync?: boolean;
      preEvaluated?: CompactionDecision;
      tracker?: CompactionTrackerLike;
      /** B19 P1-A：本次决策所用窗口尺子（layer = 分层工作集窗口；缺省 model） */
      windowBasis?: 'layer' | 'model';
      /**
       * P0-2（#1817）：模型主动压缩时由模型提供的交接摘要正文。
       *
       * 提供时跳过 Tier1/2/3 与 LLM 折叠，直接把非 system 历史折叠为一条摘要消息
       * （摘要仍须显著缩小上下文，否则 `applied:false`）；不提供则走既有压缩策略。
       */
      modelSummary?: string;
    }
  ): Promise<CompactionOutcome> {
    const windowBasis = options?.windowBasis ?? 'model';
    enterPhase('compaction:orchestrate');
    try {
      // 防止双管线并发压缩同一会话（P2-5：内存 + 磁盘双层锁，崩溃残留锁自动清除）
      let lockCompactionId: string | undefined;
      if (ctx.sessionId) {
        const acquired = compactionLockStore.tryAcquire(ctx.sessionId);
        if (acquired === null) {
          // 并发拒绝是异常路径（同会话已被另一压缩管线占用），提升为 warn 便于排查
          // B19 P1-A：不再把并发锁拒绝当成"无事发生"——结构化 degraded 回传给调用方，
          // 由其走截断兜底并给出可解释提示（后台压缩在途时主请求可见降级原因）。
          logger.warn(
            'compaction:already_in_progress — 压缩被并发锁拒绝，本轮降级跳过',
            {
              sessionId: ctx.sessionId,
              model: ctx.model,
              messageCount: messages.length,
              estimatedTokens: options?.preEvaluated?.calibratedTotal,
              windowBasis,
            }
          );
          return {
            messages,
            applied: false,
            degraded: { reason: 'lock_busy', until: Date.now() },
          };
        }
        lockCompactionId = acquired;
        logger.info('compaction:lock_acquired — 编排器已获取压缩锁', {
          sessionId: ctx.sessionId,
          compactionId: acquired,
          trigger: options?.preEvaluated?.decision ?? 'evaluate',
        });
      }

      try {
        const startTime = Date.now();
        // 排查日志：压缩触发入口——记录触发条件（消息数/估算 tokens/模型/窗口配置），
        // 与后续"决策/完成/未应用"日志串联，便于排查边界情况
        // 传入 preEvaluated 时复用其 **raw** 值，避免对巨大历史再次同步估算（阻塞事件循环）
        const entryTokens =
          options?.preEvaluated?.rawInputTokens ??
          estimateMessagesTokens(messages);
        logger.info('compaction:①触发评估', {
          sessionId: ctx.sessionId,
          model: ctx.model,
          messageCount: messages.length,
          // G2（2026-11-18）：entry 与"决策"同用 **raw** 口径（旧实现 entry 取 raw、决策取校准值）
          estimatedTokens: entryTokens,
          calibratedTotal: options?.preEvaluated?.calibratedTotal,
          estimateLowerBound: options?.preEvaluated?.estimateLowerBound,
          preEvaluated: !!options?.preEvaluated,
          configOverride: ctx.configOverride,
        });
        // 决策汇总（skip/warn/trigger 三态 + 阈值快照）：
        // 传入 preEvaluated（调用方协作式异步评估）时直接复用，跳过内部二次同步评估
        // 2026-10-21：`skip` 可能被「预算低水位 × Schema 熵」升级为 `trigger`（默认关）
        let decision =
          options?.preEvaluated ??
          (await this.evaluateCompaction(messages, ctx, options?.tracker));
        // 排查日志：决策汇总（skip/warn/trigger 三态 + 阈值快照）
        logger.info('compaction:决策', {
          decision: decision.decision,
          ratio: Number(decision.ratio.toFixed(3)),
          rawInputTokens: decision.rawInputTokens,
          calibratedTotal: decision.calibratedTotal,
          maxTokens: decision.maxTokens,
          estimateLowerBound: decision.estimateLowerBound,
          reason: decision.reason ?? null,
          sessionId: ctx.sessionId,
          // INV-EC-B4（2026-12-01）：决策窗口尺子由调用方声明（layer/model）——
          // 与 45K「分层工作集窗口」是两个概念；不得跨尺相减/相除算节省率。
          windowBasis,
        });

        // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：收敛冷却。
        // 连续 `COMPACTION_DEGRADED_AFTER_STREAK` 次 trigger 但未应用（含 Tier3 超时）
        // ⇒ 冷却期内不再调用 LLM 压缩，直接返回未应用（调用方走截断兜底）。
        if (decision.decision === 'trigger' && ctx.sessionId) {
          const until = this.degradedUntil.get(ctx.sessionId);
          if (until !== undefined) {
            if (until > Date.now()) {
              const reason =
                this.degradedReason.get(ctx.sessionId) ??
                'consecutive_no_effect';
              logger.warn(
                'compaction:degraded_skip — 压缩降级冷却中，跳过本轮 LLM 压缩',
                {
                  sessionId: ctx.sessionId,
                  until,
                  remainingMs: until - Date.now(),
                  reason,
                  consecutiveNoEffect:
                    this.consecutiveNoEffect.get(ctx.sessionId) ?? 0,
                  consecutiveLowSaving:
                    this.consecutiveLowSaving.get(ctx.sessionId) ?? 0,
                  beforeTokens: decision.rawInputTokens,
                  windowBasis,
                }
              );
              return {
                messages,
                applied: false,
                degraded: { reason, until },
              };
            }
            // 冷却到期 ⇒ 重置计数，允许重新尝试一次
            this.degradedUntil.delete(ctx.sessionId);
            this.degradedReason.delete(ctx.sessionId);
            this.consecutiveNoEffect.delete(ctx.sessionId);
            this.consecutiveLowSaving.delete(ctx.sessionId);
          }
        }

        // Skip：无需压缩（可被「预算低水位 × Schema 熵」升级，默认关）
        if (decision.decision === 'skip') {
          const escalated = await this.escalateSkipIfNeeded(decision, ctx);
          if (!escalated) {
            logger.debug('compaction:skip', {
              ratio: Number(decision.ratio.toFixed(3)),
              reason: decision.reason ?? 'below warning threshold',
              // INV-EC-B4：占用比按调用方声明的窗口尺子算
              windowBasis,
            });
            return { messages, applied: false };
          }
          decision = escalated;
        }

        // 超时治理（2026-08-13 根治）：超时保护仅约束 Tier3（LLM 调用），Tier1/2
        // 为同步毫秒级不受限——原实现 Promise.race 对"整个 _doCompact"超时，Tier2
        // 已完成但 Tier3 未完成时整个结果被丢弃（Tier2 成果白费 + 返回未压缩），
        // 且旧代码 signal 未透传导致 Tier3 僵尸请求继续跑。见 _runFullCompactionWithTimeout。
        let result: CompactionOutcome;
        try {
          result = await this._doCompact(
            messages,
            ctx,
            decision,
            startTime,
            options
          );
        } catch (err) {
          // 非超时错误：记录 + 返回 fallback，不抛向上层（上层可能没有 catch）
          await handleError(err, {
            module: 'context:compaction',
            action: 'compact',
          });
          // B3-3（2026-09-23）：失败**结构化归因 + 可被上层感知**。
          // `probePhase` 取 loopProbe 当前活跃阶段 —— 此处尚未 `exitPhase`，
          // 故必为 `compaction:orchestrate`（与阻塞转储的归因口径打通）。
          const failure: CompactionFailure = {
            reason: 'exception',
            message: err instanceof Error ? err.message : String(err),
            probePhase: currentPhase(),
            elapsedMs: Date.now() - startTime,
          };
          // 排查日志：异常未应用——结构化字段（含归因相位）而非仅一行文案，
          // 调用方据 `failure` 走各自的可见化路径（不再误报为 skip）。
          logger.warn('compaction:❌异常未应用（调用方将走截断兜底）', {
            sessionId: ctx.sessionId,
            model: ctx.model,
            error: failure.message,
            errorName: err instanceof Error ? err.name : typeof err,
            probePhase: failure.probePhase,
            elapsedMs: failure.elapsedMs,
          });
          return { messages, applied: false, failure };
        }
        // 排查日志：压缩完成（applied + 压缩后 tokens + 耗时）
        // B19 P1-A（2026-12-15）：前后**同口径**（都用 estimateMessagesTokens 全量估值）。
        // 旧实现 before 取 decision.rawInputTokens（可能是尾部下界）、after 取全量实测 ⇒
        // 同一对象出现 before < after 且 applied:true 的矛盾日志（EC-B2/B4）。
        const measuredBeforeTokens = estimateMessagesTokens(messages);
        const measuredAfterTokens = estimateMessagesTokens(result.messages);
        const effectiveApplied =
          result.applied &&
          (options?.skipTier3Sync === true
            ? isCompactionReduction(measuredBeforeTokens, measuredAfterTokens)
            : isEffectiveCompactionReduction(
                measuredBeforeTokens,
                measuredAfterTokens
              ));
        let finalResult: CompactionOutcome = result;
        if (result.applied && !effectiveApplied) {
          logger.warn('compaction:rejected_no_reduction', {
            sessionId: ctx.sessionId,
            reason: 'applied_but_not_smaller',
            beforeTokens: measuredBeforeTokens,
            afterTokens: measuredAfterTokens,
            windowBasis,
            // #2888：保留 Tier3 真实失败原因，避免被 no_reduction 掩盖
            ...(result.failure ? { failure: result.failure.message } : {}),
          });
          finalResult = {
            messages,
            applied: false,
            ...(result.failure ? { failure: result.failure } : {}),
          };
        }
        const savingPercent =
          effectiveApplied && measuredBeforeTokens > 0
            ? ((measuredBeforeTokens - measuredAfterTokens) /
                measuredBeforeTokens) *
              100
            : 0;
        logger.info('compaction:②完成', {
          sessionId: ctx.sessionId,
          applied: effectiveApplied,
          beforeTokens: measuredBeforeTokens,
          afterTokens: measuredAfterTokens,
          savingPercent: Number(savingPercent.toFixed(1)),
          elapsedMs: Date.now() - startTime,
          // INV-EC-B4：前后值**同一估值器**（内容口径）⇒ 可相减；标注本次决策所用尺子
          windowBasis,
        });

        // 2026-12-06：收敛计数 —— 只有"明确要压（trigger）却没压动"才累计；
        // B19 P1-A：trigger 且 applied 但连续低收益（<5%）同样累计，达阈值进入降级冷却。
        if (ctx.sessionId) {
          if (finalResult.applied) {
            if (decision.decision === 'trigger') {
              // #2797：skipTier3Sync 只跑 Tier1/2（Tier3 后台执行），低收益不进入降级冷却
              if (
                !options?.skipTier3Sync &&
                savingPercent < COMPACTION_LOW_SAVING_PERCENT
              ) {
                const nextLow =
                  (this.consecutiveLowSaving.get(ctx.sessionId) ?? 0) + 1;
                this.consecutiveLowSaving.set(ctx.sessionId, nextLow);
                if (nextLow >= COMPACTION_LOW_SAVING_STREAK) {
                  const until = Date.now() + COMPACTION_DEGRADED_COOLDOWN_MS;
                  this.degradedUntil.set(ctx.sessionId, until);
                  this.degradedReason.set(ctx.sessionId, 'low_saving');
                  this.consecutiveNoEffect.delete(ctx.sessionId);
                  logger.warn(
                    'compaction:degraded_enter — 连续低收益压缩，进入降级冷却',
                    {
                      sessionId: ctx.sessionId,
                      reason: 'low_saving',
                      consecutiveLowSaving: nextLow,
                      savingPercent: Number(savingPercent.toFixed(1)),
                      cooldownMs: COMPACTION_DEGRADED_COOLDOWN_MS,
                      until,
                      beforeTokens: measuredBeforeTokens,
                      windowBasis,
                    }
                  );
                } else {
                  this.degradedUntil.delete(ctx.sessionId);
                  this.degradedReason.delete(ctx.sessionId);
                  this.consecutiveNoEffect.delete(ctx.sessionId);
                }
              } else if (!options?.skipTier3Sync) {
                this.consecutiveLowSaving.delete(ctx.sessionId);
                this.consecutiveNoEffect.delete(ctx.sessionId);
                this.degradedUntil.delete(ctx.sessionId);
                this.degradedReason.delete(ctx.sessionId);
              }
            } else {
              this.consecutiveNoEffect.delete(ctx.sessionId);
              this.degradedUntil.delete(ctx.sessionId);
              this.degradedReason.delete(ctx.sessionId);
            }
          } else if (
            decision.decision === 'trigger' &&
            // 发送路径（skipTier3Sync）只跑 Tier1/2，压不动是"便宜路径没效果"，
            // 不足以证明 LLM 压缩不可用 ⇒ 只有真正跑过 Tier3 的尝试才累计降级。
            !options?.skipTier3Sync
          ) {
            const next = (this.consecutiveNoEffect.get(ctx.sessionId) ?? 0) + 1;
            this.consecutiveNoEffect.set(ctx.sessionId, next);
            this.consecutiveLowSaving.delete(ctx.sessionId);
            if (next >= COMPACTION_DEGRADED_AFTER_STREAK) {
              const until = Date.now() + COMPACTION_DEGRADED_COOLDOWN_MS;
              this.degradedUntil.set(ctx.sessionId, until);
              this.degradedReason.set(ctx.sessionId, 'consecutive_no_effect');
              logger.warn(
                'compaction:degraded_enter — 连续压缩未应用，进入降级冷却',
                {
                  sessionId: ctx.sessionId,
                  reason: 'consecutive_no_effect',
                  consecutiveNoEffect: next,
                  cooldownMs: COMPACTION_DEGRADED_COOLDOWN_MS,
                  until,
                  beforeTokens: decision.rawInputTokens,
                  failure: finalResult.failure?.message,
                  windowBasis,
                }
              );
            }
          }
        }
        return finalResult;
      } finally {
        if (ctx.sessionId && lockCompactionId) {
          compactionLockStore.release(ctx.sessionId, lockCompactionId);
        }
      }
    } finally {
      exitPhase('compaction:orchestrate');
    }
  }

  /**
   * 消息集内容指纹（P2-6 对标 deepseek-harness assertSelectedSpanStable）：
   * role + content 长度 + 前 64 字符参与 hash，用于后台压缩写回前校验
   * 压缩期间会话消息内容未被并发修改（数量守卫覆盖增删，本指纹覆盖同数量改写）。
   * @param messages 待校验的消息集
   */
  private static fingerprintMessages(messages: ChatMessage[]): string {
    let hash = 5381;
    for (const m of messages) {
      const content = typeof m.content === 'string' ? m.content : '';
      hash = ((hash << 5) + hash + m.role.length) | 0;
      hash = ((hash << 5) + hash + content.length) | 0;
      for (let i = 0; i < content.length && i < 64; i++) {
        hash = ((hash << 5) + hash + content.charCodeAt(i)) | 0;
      }
    }
    return hash.toString(36);
  }

  /**
   * 后台异步压缩会话消息（项1 落地，会话排查 2026-08-13）：
   * 发送完成后 fire-and-forget 调用，压缩结果写回会话，下一轮发送窗口更小
   * （可能 skip/warn 而非触发慢 Tier3），从而把 Tier3 的等待从"用户发送前"
   * 转移到"发送后后台"。
   * 稳定性守卫（P2-6）：压缩期间会话消息数量或内容变化 → 放弃写回，
   * 避免覆盖并发新增/修改的消息（数量守卫 + 内容指纹双重校验）。
   * @param getMessages 读取当前会话消息（引用实时值）
   * @param setMessages 写回压缩结果
   * @returns 是否已写回
   */
  async compactSessionInBackground(
    getMessages: () => ChatMessage[],
    setMessages: (messages: ChatMessage[]) => void,
    ctx: CompactionContext,
    options?: {
      /**
       * 2026-12-03：提交压缩结果（写 `context/compaction` 事件 + 投影持久化）。
       * 返回 `false` ⇒ 放弃写回（A-4：事件/持久化不成立时不得只改内存）。
       * 缺省 ⇒ 旧行为（仅内存写回，不持久化）。
       */
      commit?: (
        beforeMessages: ChatMessage[],
        afterMessages: ChatMessage[],
        summaryEnvelope?: unknown
      ) => Promise<boolean>;
      /** P0-2（#1817）：模型主动压缩的预评估决策（强制 trigger，绕过阈值） */
      preEvaluated?: CompactionDecision;
      /** P0-2（#1817）：模型主动压缩的交接摘要正文（缺省 ⇒ 系统摘要） */
      modelSummary?: string;
    }
  ): Promise<boolean> {
    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：**单飞**。
    // 每轮 finalize 都 fire-and-forget 启动后台压缩；上一轮未结束时下一轮可再启动，
    // 叠加 60s Tier3 超时 ⇒ 同一会话出现两条并行/相邻的压缩请求（实测锁获取 182 次）。
    // 同一会话已有在途任务 ⇒ 直接复用其 Promise，不重复启动（不改变最终结果语义）。
    const key = ctx.sessionId;
    if (!key) {
      return this._compactSessionInBackground(
        getMessages,
        setMessages,
        ctx,
        0,
        options
      );
    }
    const running = this.bgCompactionInFlight.get(key);
    if (running) {
      logger.info(
        'compaction:bg_skip_inflight — 后台压缩已在途，跳过重复启动',
        {
          sessionId: key,
          model: ctx.model,
        }
      );
      return running;
    }
    const promise = this._compactSessionInBackground(
      getMessages,
      setMessages,
      ctx,
      0,
      options
    ).finally(() => {
      if (this.bgCompactionInFlight.get(key) === promise) {
        this.bgCompactionInFlight.delete(key);
      }
    });
    this.bgCompactionInFlight.set(key, promise);
    return promise;
  }

  /**
   * 实现体：`attempt` 为 CAS 冲突后的重试序号（0 = 首次）。
   *
   * 守卫失败 ⇒ 若还有重试额度，用**最新**消息重跑（见 `COMPACTION_BG_CAS_MAX_RETRIES`）；
   * 额度用尽 ⇒ 按原语义放弃写回并如实告警（不静默覆盖并发新增/修改）。
   */
  private async _compactSessionInBackground(
    getMessages: () => ChatMessage[],
    setMessages: (messages: ChatMessage[]) => void,
    ctx: CompactionContext,
    attempt: number,
    options?: {
      commit?: (
        beforeMessages: ChatMessage[],
        afterMessages: ChatMessage[],
        summaryEnvelope?: unknown
      ) => Promise<boolean>;
      preEvaluated?: CompactionDecision;
      modelSummary?: string;
    }
  ): Promise<boolean> {
    // 浅拷贝快照：提交折叠区间需要"压缩前"的稳定顺序（对象本身只读）
    const snapshotMessages = getMessages().slice();
    const snapshotCount = snapshotMessages.length;
    if (snapshotCount === 0) return false;
    // 压缩开始前的内容指纹（压缩期间可能被并发修改）
    const snapshotFingerprint =
      CompactionOrchestrator.fingerprintMessages(getMessages());
    // 排查日志：后台压缩入口（记录触发条件，与 compact() 内部"①触发评估/决策"日志串联）
    logger.info('compaction:bg_start — 后台压缩开始', {
      sessionId: ctx.sessionId,
      model: ctx.model,
      messageCount: snapshotCount,
      attempt,
    });
    const result = await this.compact(getMessages(), ctx, {
      ...(options?.preEvaluated ? { preEvaluated: options.preEvaluated } : {}),
      ...(options?.modelSummary !== undefined
        ? { modelSummary: options.modelSummary }
        : {}),
    });
    if (!result.applied) {
      // 排查日志：压缩未应用（决策 skip 或压缩未降体积）——区分"无需压缩"与"压缩失败"
      logger.debug('compaction:bg_no_effect — 压缩未应用', {
        sessionId: ctx.sessionId,
        messageCount: snapshotCount,
      });
      return false;
    }
    // 守卫①：压缩期间消息数量变化（有新消息/删除）→ 放弃写回（避免覆盖新增）
    if (getMessages().length !== snapshotCount) {
      return this._retryOrSkipBackgroundCompaction(
        getMessages,
        setMessages,
        ctx,
        attempt,
        'count-changed',
        {
          sessionId: ctx.sessionId,
          snapshotCount,
          currentCount: getMessages().length,
        },
        options
      );
    }
    // 守卫②（P2-6）：数量相同但内容被并发改写（替换/编辑消息）→ 放弃写回
    if (
      CompactionOrchestrator.fingerprintMessages(getMessages()) !==
      snapshotFingerprint
    ) {
      return this._retryOrSkipBackgroundCompaction(
        getMessages,
        setMessages,
        ctx,
        attempt,
        'fingerprint-changed',
        { sessionId: ctx.sessionId, snapshotCount },
        options
      );
    }
    // 2026-12-03：后台压缩也必须事件化 + 持久化（否则重启回全量、摘要不可重建）。
    // 提交失败 ⇒ 放弃写回（A-4），不改内存。
    if (options?.commit) {
      const committed = await options.commit(
        snapshotMessages,
        result.messages,
        result.summaryEnvelope
      );
      if (!committed) {
        logger.warn(
          'compaction:bg_commit_rejected — 压缩结果未能事件化/持久化，放弃写回',
          {
            sessionId: ctx.sessionId,
            beforeCount: snapshotCount,
            afterCount: result.messages.length,
            attempt,
          }
        );
        return false;
      }
    }
    setMessages(result.messages);
    logger.info('compaction:bg_applied — 后台压缩已写回会话', {
      sessionId: ctx.sessionId,
      messageCount: result.messages.length,
      beforeCount: snapshotCount,
      attempt,
    });
    return true;
  }

  /** CAS 冲突处置：有额度 ⇒ 按最新快照重跑；无额度 ⇒ 放弃并如实告警 */
  private async _retryOrSkipBackgroundCompaction(
    getMessages: () => ChatMessage[],
    setMessages: (messages: ChatMessage[]) => void,
    ctx: CompactionContext,
    attempt: number,
    reason: 'count-changed' | 'fingerprint-changed',
    detail: Record<string, unknown>,
    options?: {
      commit?: (
        beforeMessages: ChatMessage[],
        afterMessages: ChatMessage[],
        summaryEnvelope?: unknown
      ) => Promise<boolean>;
      preEvaluated?: CompactionDecision;
      modelSummary?: string;
    }
  ): Promise<boolean> {
    if (attempt < COMPACTION_BG_CAS_MAX_RETRIES) {
      logger.info(
        'compaction:bg_retry_cas — 压缩期间消息变化，按最新快照重跑',
        {
          ...detail,
          reason,
          attempt: attempt + 1,
        }
      );
      return this._compactSessionInBackground(
        getMessages,
        setMessages,
        ctx,
        attempt + 1,
        options
      );
    }
    logger.warn('compaction:bg_skip — 压缩期间消息变化，放弃写回', {
      ...detail,
      reason,
      attempts: attempt + 1,
    });
    return false;
  }

  /** 执行压缩管线。Tier1/2 为同步毫秒级；Tier3 带独立超时（见 _runFullCompactionWithTimeout） */
  private async _doCompact(
    messages: ChatMessage[],
    ctx: CompactionContext,
    decision: CompactionDecision,
    startTime: number,
    options?: {
      skipTier3Sync?: boolean;
      windowBasis?: 'layer' | 'model';
      modelSummary?: string;
    }
  ): Promise<CompactionOutcome> {
    const windowBasis = options?.windowBasis ?? 'model';
    this.touchSessionState(ctx.sessionId ?? 'unknown');
    const beforeTokens = decision.rawInputTokens;
    // issue #2616：决策侧 raw 含固定请求 overhead（工具定义等），实测 messages 口径不含；
    // 比较/超预算判定统一补回同一 overhead，避免把口径差异误报为估值偏差。
    const inputOverheadTokens = decision.inputOverheadTokens ?? 0;
    /**
     * 2026-11-18（真机 `session_mwkthat73b80a6724f`）：**与压缩后同口径**的体积基线。
     *
     * `decision.rawInputTokens` 是**尾部估算**（D-232/D-233：达 1× 窗口即提前返回 ⇒ 可能是**下界**）；
     * 这里用 `estimateMessagesTokens`（全量）作为实测基线，二者都属 E1（raw）口径，
     * 差值只可能来自"下界" ⇒ 由 `estimateLowerBound` 标记解释，不再有"校准值减原始值"的假数字。
     */
    const measuredBeforeTokens = estimateMessagesTokens(messages);

    // G-05：影子观察（只记录「若启用 20% 水位是否会触发」，不改决策/不额外调用 LLM）
    await this.logUsdWaterlineShadow(ctx.sessionId, decision.decision);

    // Run before hooks
    await hookRegistry.runBeforeCompact({
      tier: decision.decision === 'trigger' ? 2 : 1,
      trigger: decision.decision === 'warn' ? 'auto_warn' : 'blocking_trigger',
      messages,
      beforeTokens: measuredBeforeTokens,
      maxTokens: decision.maxTokens,
      sessionId: ctx.sessionId,
    });

    let result: CompactionOutcome;
    let tier: 1 | 2 | 3;
    let triggerLabel: string;
    /**
     * 2026-12-06（INV-EC-O2）：Tier3 已如实归因的失败（超时/异常）。
     * Tier2 也无效时 result 仍是 Tier2 的 `applied:false`，若不把 Tier3 的失败带出去，
     * 上层会继续把"摘要请求超时"记成「Tier1/2/3 均无效果」。
     */
    let tier3Failure: CompactionFailure | undefined;

    const modelSummary =
      typeof options?.modelSummary === 'string' &&
      options.modelSummary.trim().length > 0
        ? options.modelSummary.trim()
        : undefined;
    if (modelSummary) {
      // P0-2（#1817）：模型提供交接摘要 ⇒ 直接折叠（不经 Tier1/2/3，不调用 LLM）。
      tier = 3;
      triggerLabel = 'model_summary';
      result = applyModelSummaryCompaction(messages, modelSummary);
      logger.info('compaction:model_summary_applied', {
        sessionId: ctx.sessionId,
        applied: result.applied,
        summaryChars: modelSummary.length,
      });
    } else if (decision.decision === 'warn') {
      // Warn 阶段：尝试 Tier 1 MicroCompaction
      tier = 1;
      triggerLabel = 'warn_micro';
      logger.debug('compaction:trying_tier1', {
        reason: triggerLabel,
        beforeTokens,
      });

      const microResult = applyMicroCompaction({ messages });
      if (microResult.applied) {
        result = { messages: microResult.messages, applied: true };
      } else if (microResult.protectedCount > 0) {
        // 2026-12-19（session_mxu061med045fd3b45）：旧的候选全是受保护的小结果（探针/错误回执等）
        // ⇒ 没有可清的「大结果」；此时若回退 Tier2 Snip，会为极低收益把早期探针连同中间轮次一起裁掉。
        // warn 是软信号（消息数 >50 等），停在「无操作」即可，等真正接近窗口时再由 trigger 路径处理。
        logger.debug('compaction:tier1_protected_noop', {
          sessionId: ctx.sessionId,
          protectedCount: microResult.protectedCount,
          beforeTokens,
        });
        result = {
          messages,
          applied: false,
          noopReason: 'protected_only',
        };
      } else {
        // Micro 无效果，尝试 Tier 2 Snip
        tier = 2;
        triggerLabel = 'warn_snip';
        logger.debug('compaction:trying_tier2', {
          reason: 'micro_no_effect',
          beforeTokens,
        });

        const snipResult = snipMessages(messages);
        result = { messages: snipResult.messages, applied: snipResult.applied };
      }
    } else {
      // Trigger：直接 Tier 2 Snip
      tier = 2;
      triggerLabel = 'blocking_trigger';
      const snipResult = snipMessages(messages);
      result = { messages: snipResult.messages, applied: snipResult.applied };

      // Tier 2 无效或仍超限 → 尝试 Tier 3 LLM Full Compaction（带独立超时，
      // 超时只中断 LLM 调用并保留 Tier2 结果，不再丢弃整个压缩成果）
      if (
        !result.applied ||
        (await this.isStillOverBudget(
          result.messages,
          ctx,
          // 仅分层窗口（layer）需要传入决策的 maxTokens：此时 ctx 只能按 model 窗口重评，
          // 会把 74,880 误判为「未超 128k 窗口」；model 口径保持原重评路径。
          windowBasis === 'layer' ? decision.maxTokens : undefined
        ))
      ) {
        logger.info('compaction:escalating_to_tier3', {
          reason: result.applied ? 'snip_insufficient' : 'snip_no_effect',
          beforeTokens,
        });

        // 异步压缩模式（2026-08-14 补充落地）：发送路径不阻塞等待 LLM 摘要。
        // Tier2 结果立即返回（毫秒级 + C5 截断兜底保证不超窗口），Tier3 由
        // 调用方发送后经 compactSessionInBackground 后台执行写回会话。
        if (options?.skipTier3Sync) {
          logger.info(
            'compaction:async — 发送路径跳过同步 Tier3（后台执行写回）',
            {
              sessionId: ctx.sessionId,
              tier2Applied: result.applied,
            }
          );
        } else {
          const fullResult = await this._runFullCompactionWithTimeout(
            result.messages,
            ctx
          );
          if (fullResult.failure) tier3Failure = fullResult.failure;
          if (fullResult.applied) {
            // 2026-11-18（真机 `session_mwkthat73b80a6724f`）：**折叠后必须真的变小**。
            // 实测两次 Tier3 都是"消息 779→560 条、token 169331→196778（+16%）"——折叠产物
            // （facts 注入）比被折叠的内容更大，却仍按 `applied:true` 写回会话 ⇒ 上下文继续
            // 超窗（196778 > 128000）且原始细节已丢。这里用**同一估值器**前后对比，
            // 不降反升即拒绝采纳（保留 Tier2 结果），并如实留痕。
            const tier2Tokens = estimateMessagesTokens(result.messages);
            const tier3Tokens = estimateMessagesTokens(fullResult.messages);
            if (tier3Tokens < tier2Tokens) {
              tier = 3;
              triggerLabel = 'full_compaction';
              result = fullResult;
            } else {
              logger.warn('compaction:tier3_rejected_no_reduction', {
                sessionId: ctx.sessionId,
                tier2Tokens,
                tier3Tokens,
                messageCountBefore: result.messages.length,
                messageCountAfter: fullResult.messages.length,
              });
            }
          }
        }
      }
    }

    if (!result.applied) {
      // 2026-12-26（Phase 34）：warn 阶段 Tier1 仅剩受保护小结果是预期无操作，
      // 已在上方记 debug；不再按失败落 warn 造成每轮刷屏。
      if (result.noopReason === 'protected_only') {
        return {
          messages,
          applied: false,
          noopReason: 'protected_only',
        };
      }
      logger.warn('compaction:no_effect', {
        tier,
        trigger: triggerLabel,
        beforeTokens,
        // 2026-12-06：若 Tier3 已明确失败（超时/异常），此处不再谎报"仅无效果"
        tier3Failure: tier3Failure?.message,
      });
      return {
        messages,
        applied: false,
        ...(tier3Failure ? { failure: tier3Failure } : {}),
      };
    }

    // 计算节省（**前后同口径**：都用 `estimateMessagesTokens`）
    let afterTokens = estimateMessagesTokens(result.messages);
    // #2894：分层窗口压缩（layer）后仍超预算 ⇒ 继续确定性裁剪旧消息直到进入窗口，
    // 避免仅记录 still_over_budget/rejected_no_reduction 后继续超预算运行。
    if (
      windowBasis === 'layer' &&
      decision.maxTokens > 0 &&
      afterTokens > decision.maxTokens
    ) {
      const trimmed = this.deterministicTrimToBudget(
        result.messages,
        decision.maxTokens
      );
      const trimmedTokens = estimateMessagesTokens(trimmed);
      if (trimmedTokens < afterTokens) {
        logger.warn('compaction:layer_deterministic_trim', {
          sessionId: ctx.sessionId,
          tier,
          beforeTokens: afterTokens,
          afterTokens: trimmedTokens,
          maxTokens: decision.maxTokens,
          droppedMessages: result.messages.length - trimmed.length,
        });
        result = { ...result, messages: trimmed };
        afterTokens = trimmedTokens;
      }
    }
    // S4/B2（2026-11-30，INV-EC-B2）：**applied 必须真的变小**。
    // Tier3 已在上面按同一估值器拒绝"不降反升"；这里对 Tier1/2 及任何回退路径统一兜底：
    // 不变量是「采纳 ⇒ after < before」。宁可保留原上下文并如实归因，也不写回膨胀/等量结果。
    if (
      !(options?.skipTier3Sync === true
        ? isCompactionReduction(measuredBeforeTokens, afterTokens)
        : isEffectiveCompactionReduction(measuredBeforeTokens, afterTokens))
    ) {
      logger.warn('compaction:rejected_no_reduction', {
        sessionId: ctx.sessionId,
        tier,
        trigger: triggerLabel,
        beforeTokens: measuredBeforeTokens,
        afterTokens,
        reason: 'ineffective_yield',
        // #2888：Tier3 摘要调用失败时保留真实归因，不被低收益/无效果覆盖
        ...(tier3Failure ? { tier3Failure: tier3Failure.message } : {}),
      });
      return {
        messages,
        applied: false,
        ...(tier3Failure ? { failure: tier3Failure } : {}),
      };
    }
    const savingPercent =
      measuredBeforeTokens > 0
        ? ((measuredBeforeTokens - afterTokens) / measuredBeforeTokens) * 100
        : 0;
    // 口径分裂**不得静默**：决策估值（校准后）与实测值（原始）差异 >10% ⇒ 留痕。
    // 该差异本身是独立缺陷（三套估值并存），此处只保证本函数的"前后"可比。
    const measuredBeforeWithOverhead =
      measuredBeforeTokens + inputOverheadTokens;
    const afterTokensWithOverhead = afterTokens + inputOverheadTokens;
    if (
      beforeTokens > 0 &&
      Math.abs(measuredBeforeWithOverhead - beforeTokens) / beforeTokens > 0.1
    ) {
      // #2682：estimateLowerBound=true 时决策侧 raw 只是“尾部累计到 1× 窗口即停”的下界，
      // 实测全量 > 下界属于该口径的正常区间，不再作为错误告警刷屏；实测值仍直接用于
      // 压缩后减幅判定、超预算判定与 Tier3 升级判定。
      if (
        decision.estimateLowerBound &&
        measuredBeforeWithOverhead >= beforeTokens
      ) {
        logger.info('compaction:token_estimate_lower_bound_range', {
          sessionId: ctx.sessionId,
          decisionRawInputTokens: beforeTokens,
          measuredRawInputTokens: measuredBeforeTokens,
          inputOverheadTokens,
          calibratedTotal: decision.calibratedTotal,
          estimateLowerBound: true,
          measuredRatio: Number(
            (measuredBeforeWithOverhead / beforeTokens).toFixed(2)
          ),
        });
      } else {
        logger.warn('compaction:token_estimate_mismatch', {
          sessionId: ctx.sessionId,
          decisionRawInputTokens: beforeTokens,
          measuredRawInputTokens: measuredBeforeTokens,
          inputOverheadTokens,
          calibratedTotal: decision.calibratedTotal,
          estimateLowerBound: decision.estimateLowerBound,
          calibrationNote:
            '非下界场景决策 raw 与全量实测应同口径；差异 >10% 视为估值偏差，按实测值继续压缩/判定',
        });
      }
    }
    // 压缩后仍超窗 ⇒ 必须可见（旧实现只写 applied:true，会话继续以 1.5× 窗口运行）
    if (
      decision.maxTokens > 0 &&
      afterTokensWithOverhead > decision.maxTokens
    ) {
      logger.warn('compaction:still_over_budget_after_compaction', {
        sessionId: ctx.sessionId,
        tier,
        afterTokens,
        afterTokensWithOverhead,
        inputOverheadTokens,
        maxTokens: decision.maxTokens,
        measuredBeforeTokens,
        // INV-EC-B4：比较双方同尺（maxTokens 即本次决策所用窗口）
        windowBasis,
      });
    }
    const durationMs = Date.now() - startTime;
    // #2909：压缩生效前归档原始轨迹；摘要仅附带 archive 路径与 seq 区间索引
    const archive = archiveCompactionTrajectory({
      sessionId: ctx.sessionId,
      beforeTokens: measuredBeforeTokens,
      afterTokens,
      messages,
    });
    if (archive) {
      result = {
        ...result,
        archivePath: archive.path,
        ...(result.summaryEnvelope
          ? {
              summaryEnvelope: {
                ...result.summaryEnvelope,
                archivePath: archive.path,
                archiveSeqRange: {
                  from: archive.seqFrom ?? null,
                  to: archive.seqTo ?? null,
                },
              },
            }
          : {}),
      };
      logger.info('compaction:trajectory_archived', {
        sessionId: ctx.sessionId,
        tier,
        archivePath: archive.path,
        bytes: archive.bytes,
        messageCount: messages.length,
      });
    } else if (ctx.sessionId) {
      logger.debug('compaction:trajectory_archive_failed', {
        sessionId: ctx.sessionId,
        tier,
      });
    }

    // 记录反抖动数据（Tier 2 及以上）——C7 收敛：委托 UnifiedTokenTracker.recordCompaction
    if (tier >= 2) {
      this.recordSaving(savingPercent, measuredBeforeTokens, afterTokens);
    }

    // Run tier trigger hook
    await hookRegistry.runTierTrigger(tier, triggerLabel, measuredBeforeTokens);

    // Run after hooks
    await hookRegistry.runAfterCompact({
      tier,
      afterTokens,
      savingPercent,
      durationMs,
    });

    // 记录指标（before/after **同源**：都是 `estimateMessagesTokens`）
    compactionMetricsTracker.record({
      timestamp: new Date().toISOString(),
      tier,
      trigger: triggerLabel,
      beforeTokens: measuredBeforeTokens,
      afterTokens,
      savingPercent,
      durationMs,
      sessionId: ctx.sessionId,
      decisions: [decision.reason ?? `ratio=${decision.ratio.toFixed(2)}`],
      // M5（2026-10-06）：仅 Tier 3 折叠后产出；其余 tier 为 undefined（如实缺省）
      retention: result.retention,
    });

    // M5（2026-10-06）：保留度不达标 ⇒ **仅告警**（不改压缩行为，fail-open；M5 裁定 D3=(a)）
    if (
      result.retention &&
      result.retention.total > 0 &&
      result.retention.ratio < DEFAULT_RETENTION_WARN_RATIO
    ) {
      logger.warn('compaction:low_retention', {
        tier,
        trigger: triggerLabel,
        ratio: Number(result.retention.ratio.toFixed(3)),
        total: result.retention.total,
        retained: result.retention.retained,
        missing: result.retention.missing,
        sessionId: ctx.sessionId,
      });
    }

    logger.info('compaction:applied', {
      tier,
      trigger: triggerLabel,
      // 2026-11-21（P4 真机复验发现）：`beforeTokens` 与 `savingPercent`/`afterTokens`
      // 必须**同口径**（都取 `measuredBeforeTokens` = 全量估算）。此前这里记的是
      // `decision.rawInputTokens`（可能是 1× 窗口下界）⇒ 日志里 "省了 60%" 却对不上 before。
      // 决策侧的 raw 另记 `decisionRawInputTokens`，两者差异由 `estimateLowerBound` 解释。
      beforeTokens: measuredBeforeTokens,
      afterTokens,
      savingPercent: Number(savingPercent.toFixed(1)),
      decisionRawInputTokens: beforeTokens,
      ...(inputOverheadTokens > 0 ? { inputOverheadTokens } : {}),
      estimateLowerBound: decision.estimateLowerBound,
      durationMs,
      // T25-03：带 sessionId 才能把「升级触发（compaction:escalated）」与其压缩结果配对，
      // 供离线取证脚本统计「升级后 token 降幅中位数」（否则只能靠时间窗猜，不可信）。
      sessionId: ctx.sessionId,
    });

    return result;
  }

  /**
   * #2894：确定性裁剪到 token 预算 —— 保留 system 消息与最新消息，按从旧到新丢弃非 system 消息；
   * 若仍超限则截断最新文本消息内容，保证输出不超过 maxTokens（system 本身超限除外）。
   */
  private deterministicTrimToBudget(
    messages: ChatMessage[],
    maxTokens: number
  ): ChatMessage[] {
    const systemMessages = messages.filter((m) => m.role === 'system');
    const nonSystem = messages.filter((m) => m.role !== 'system');
    let kept = [...nonSystem];
    const total = (list: ChatMessage[]): number =>
      estimateMessagesTokens([...systemMessages, ...list] as never);
    while (kept.length > 1 && total(kept) > maxTokens) {
      kept.shift();
    }
    let out = [...systemMessages, ...kept];
    if (total(kept) > maxTokens && kept.length > 0) {
      const last = kept[kept.length - 1]!;
      if (typeof last.content === 'string' && last.content.length > 0) {
        let content = last.content;
        // 二分缩短最新消息文本，保证最终 <= maxTokens
        let lo = 0;
        let hi = content.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          const candidate = { ...last, content: content.slice(0, mid) };
          const candidateList = [...kept.slice(0, -1), candidate];
          if (total(candidateList) <= maxTokens) lo = mid;
          else hi = mid - 1;
        }
        content = content.slice(0, Math.max(lo, 0));
        kept = [...kept.slice(0, -1), { ...last, content }];
        out = [...systemMessages, ...kept];
      }
    }
    return out;
  }

  /**
   * 压缩升级（2026-10-21，外部建议 §三）：`skip` 决策在「预算低水位 × Schema 熵超标」时
   * 提升为 `trigger`（继续走既有 Tier 2 → Tier 3 管线）。
   *
   * **默认关**（`CONTEXT_COMPACTION_ESCALATION`；与 G-05 取证"低水位成功样本不足"一致）。
   * 关 / 任一信号不可用（未配置金额上限、尚无熵观测、读取失败）⇒ 返回 `null`（零行为变更、不臆造）。
   */
  private async escalateSkipIfNeeded(
    decision: CompactionDecision,
    ctx: CompactionContext
  ): Promise<CompactionDecision | null> {
    if (!feature('CONTEXT_COMPACTION_ESCALATION')) return null;
    try {
      const usd = await getCompactionRuntimePort().getUsdState();
      const shadow = evaluateUsdWaterlineShadow(usd.usedUsd, usd.limitUsd);
      if (!shadow) return null;
      const signals = await getCompactionRuntimePort().getEscalationSignals();
      const verdict = shouldEscalateCompaction({
        remainingPct: shadow.remainingPct,
        entropyPercent: signals.entropyPercent,
        entropyThresholdPct: signals.thresholdPct,
      });
      if (!verdict.escalate) return null;
      logger.info('compaction:escalated', {
        sessionId: ctx.sessionId,
        remainingPct: shadow.remainingPct,
        reason: verdict.reason ?? null,
      });
      return { ...decision, decision: 'trigger', reason: verdict.reason };
    } catch (err) {
      // @ignore-catch — 升级判定失败不得影响原 skip 决策（CS03）
      logger.debug('compaction:escalation_failed', {
        sessionId: ctx.sessionId,
        error: String(err),
      });
      return null;
    }
  }

  /**
   * G-05 影子观察：记录当前 USD 剩余水位与「20% 规则是否会触发」。
   *
   * **只读**：动态取 `query` 的日预算快照；失败/未配置 ⇒ 不记录（不臆造）。
   * 不含任何压缩决策或额外模型调用（真实触发仍需复评后另行立项）。
   */
  private async logUsdWaterlineShadow(
    sessionId: string | undefined,
    decision: string
  ): Promise<void> {
    try {
      const usd = await getCompactionRuntimePort().getUsdState();
      const shadow = evaluateUsdWaterlineShadow(usd.usedUsd, usd.limitUsd);
      if (!shadow) return;
      logger.info('compaction:usd_waterline_shadow', {
        sessionId,
        decision,
        remainingPct: shadow.remainingPct,
        wouldTriggerAt20: shadow.wouldTriggerAt20,
      });
    } catch (err) {
      logger.debug('compaction:usd_waterline_shadow_failed', {
        error: String(err),
      });
    }
  }

  /**
   * Tier 3 LLM 压缩 + 独立超时（2026-08-13 根治超时问题）：
   * 超时只中断 LLM 调用（signal 经 aiService/OpenAIProvider 透传真正 abort，消灭僵尸请求）。
   * 与旧实现"Promise.race 整体超时丢弃整个 _doCompact"的区别：Tier1/2 同步毫秒级不受限。
   *
   * P1-2（2026-11-04）：超时不再**立即丢弃**已完成的折叠批次 —— 交给
   * `runTier3WithTimeout`（主超时 → abort → 宽限收敛窗口），能拿回部分结果就采用，
   * 拿不回才回退 tier2（`fallbackMessages`）。
   */
  private async _runFullCompactionWithTimeout(
    messages: ChatMessage[],
    ctx: CompactionContext
  ): Promise<CompactionOutcome> {
    const abortCtrl = new AbortController();
    const { outcome, timedOut, keptPartial } = await runTier3WithTimeout({
      work: this.runFullCompaction(messages, ctx, abortCtrl.signal),
      abort: () => abortCtrl.abort(),
      timeoutMs: COMPACTION_TIMEOUT_MS,
      graceMs: TIER3_ABORT_GRACE_MS,
      fallbackMessages: messages,
    });
    if (timedOut) {
      if (keptPartial) {
        logger.warn('compaction:tier3 超时但保留已完成折叠', {
          sessionId: ctx.sessionId,
          timeoutMs: COMPACTION_TIMEOUT_MS,
          afterTokens: estimateMessagesTokens(outcome.messages),
        });
      } else {
        logger.warn('compaction:❌tier3 超时（保留 tier2 结果）', {
          sessionId: ctx.sessionId,
          timeoutMs: COMPACTION_TIMEOUT_MS,
        });
        // 2026-12-06（INV-EC-O2）：超时**必须如实归因**。此前只返回 applied:false，
        // 上层把"摘要请求超时"误报成「Tier1/2/3 均无效果」（真机
        // `session_mxaxhbevc6e723c708`：Gemini 摘要调用 60s 超时 4 次，全部被这样记）。
        return {
          ...outcome,
          applied: false,
          failure: {
            reason: 'exception',
            message:
              `Tier3 摘要请求超时（${COMPACTION_TIMEOUT_MS / 1000}s 未返回）；` +
              '可在「模型管理 → 任务分工」更换响应更快的模型后重试',
            probePhase: null,
            elapsedMs: COMPACTION_TIMEOUT_MS,
          },
        };
      }
    }
    return outcome;
  }

  /**
   * Tier 3: LLM Full Compaction — 将对话历史压缩为结构化摘要
   * P2-15: 使用 StructuredCompactionPrompt 5 字段结构化格式，
   * 替代自由文本 FULL_COMPACTION_PROMPT，提升信息保留率。
   */
  private async runFullCompaction(
    messages: ChatMessage[],
    ctx: CompactionContext,
    signal?: AbortSignal
  ): Promise<CompactionOutcome> {
    /** 本次压缩尝试的起始时刻（失败归因的 elapsedMs 口径） */
    const startedAt = Date.now();
    /** 单批摘要失败的**首个真实原因**（INV-EC-O2：不让"超时"被记成"无效果"） */
    const foldFailure: { message?: string } = {};
    try {
      // C1 修复（压缩链路排查 2026-08-13）：保留头部连续的 system 消息（system prompt
      // 应在列表开头），而非仅取前 2 条过滤——原实现若前 2 条无 system（被 isTaskMessage
      // 过滤/顺序异常）导致 headMessages 为空，原 system prompt（工具定义/角色设定）会
      // 随历史一起被 LLM 压缩进摘要而丢失。
      let headIdx = 0;
      while (headIdx < messages.length && messages[headIdx].role === 'system') {
        headIdx++;
      }
      const headMessages = messages.slice(0, headIdx);
      // 断点 3 修复（2026-08-14 排查）：头部无 system 时**不再跳过**——原实现直接
      // 回退（applied:false）导致纯用户会话 tier3 永不压缩，上下文无限膨胀（实测
      // 单次输入 411 万 tokens，超 128k 上限 32 倍）。无 system prompt 可保护时，
      // 压缩全部消息并以摘要作为新 system 消息注入，行为安全。
      const toCompress =
        headMessages.length === 0 ? messages : messages.slice(headIdx);

      const beforeTokens = estimateMessagesTokens(messages);
      const shadowedTokens = estimateMessagesTokens(toCompress);
      if (shadowedTokens < 50) return { messages, applied: false };
      // P0 压缩超时治理：进入 LLM 调用前再查一次信号，避免超时后仍发起请求
      if (signal?.aborted) return { messages, applied: false };

      // ===== R1（2026-09-16）迭代折叠早轮：让 Tier3 真实降 token =====
      // 根因：原实现**单次**把整个 toCompress（实测 ~170K）压成一条 max_tokens=2560 的
      // 摘要，覆盖严重不足且大段硬校验难达标 → 缩影 `applied:false`，上下文不下降，
      // 每轮还白跑全量 re-tokenize。
      // 方案：从**最早的中间轮**取一小批（≤FOLD_BATCH_SOURCE_TOKENS，单次摘要可覆盖），
      // 生成该批摘要并摘下，循环直至剩余上下文进入目标窗口或无可折叠内容；批量校验
      // 降 token（批内降易达标），保证渐进真实下降。
      // R1：AI 服务优先用注入实例（端到端测试），缺省动态 import 生产 @modules/ai 的 default 导出
      const aiService = this.aiService ?? (await getAiService()).default;
      // 2026-12-25 answered-route：从最近 assistant 消息 metadata.model 取实际应答模型
      let answeredModel: string | undefined;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i] as ChatMessage & {
          metadata?: Record<string, unknown>;
        };
        if (msg.role !== 'assistant') continue;
        const model = msg.metadata?.model;
        if (typeof model === 'string' && model.trim().length > 0) {
          answeredModel = model.trim();
          break;
        }
      }
      // 2026-12-06（R1-4）：摘要模型独立路由；未配置 summary ⇒ answered-route → 主模型
      const summaryRoute = await resolveCompactionSummaryModel(
        ctx.model || '',
        answeredModel
      );
      const summaryModel = summaryRoute.model;
      if (summaryModel && summaryModel !== ctx.model) {
        logger.info('compaction:using_summary_model', {
          sessionId: ctx.sessionId,
          mainModel: ctx.model,
          summaryModel,
        });
      }
      // P2-15: 优先使用结构化 prompt（5 字段），解析失败时回退到自由文本
      const {
        COMPACTION_USER_PROMPT,
        parseCompactionSummary,
        renderCompactionSummary,
      } = await import('./StructuredCompactionPrompt');

      const folded: string[] = []; // 已摘除早轮摘要（按旧→新顺序）
      // M5（2026-10-06）：各批「折叠区保留度」——source = 被折叠批原文 / target = 该批摘要
      const retentionResults: RetentionResult[] = [];
      /** P1-2：本次压缩中因保留度不达标而补挂「结构化事实」的批数 */
      let factsInjected = 0;
      let pool = [...toCompress]; // 尚未处理的中间+近期消息（旧→新）
      let iteration = 0;
      // P1-16（2026-10-05）：跨批 usage 累加器——迭代折叠的各批摘要调用用量逐批累加，
      // 最终写入 summaryEnvelope.usage；一批都拿不到 ⇒ 保持空 ⇒ 省略 usage。
      const usageCollector: CompactionUsageCollector = {};

      while (pool.length > 0 && iteration < FOLD_MAX_ITERATIONS) {
        // P0 压缩超时治理：每个批折叠前再查一次信号，避免超时后仍发起请求
        if (signal?.aborted) {
          logger.warn('compaction:tier3_aborted_mid_fold', {
            iteration,
            foldedBatches: folded.length,
          });
          break;
        }
        // 取最早的一小批（累积到接近 FOLD_BATCH_SOURCE_TOKENS，避免把单条消息打散；
        // 便于单次摘要覆盖该批，批内降 token 易达标）
        const { batch, rest } = extractEarliestBatch(
          pool,
          FOLD_BATCH_SOURCE_TOKENS
        );
        pool = rest;
        const batchTokens = estimateMessagesTokens(batch);
        // 剩余不足 / 无实际可压缩内容 → 保留残余，结束折叠
        if (batch.length === 0 || batchTokens < 100) {
          pool = [...batch, ...pool];
          break;
        }

        // P2-15 结构化摘要单批折叠（P1-1 KV 前缀复用：headMessages + 该批 + 指令）
        // 失败返回 null → 保留残余并停止折叠，不整体回退。
        const summary = await this._foldBatchSummary(
          aiService,
          {
            COMPACTION_USER_PROMPT,
            parseCompactionSummary,
            renderCompactionSummary,
          },
          headMessages,
          batch,
          ctx,
          // 2026-12-06（R1-4）：摘要走独立路由模型（空 ⇒ 内部回退 ctx.model）
          summaryModel,
          signal,
          // P1-16：把本批摘要调用的 usage 累加进跨批累加器
          usageCollector,
          // INV-EC-O2：真实失败原因上报（见 _foldBatchSummary 的 failureSink 说明）
          foldFailure
        );
        if (summary === null) break;

        // 单批有效性校验（P1-2 对齐，作用于"单批"，批内降 token 易达标）：
        // 摘要不得大于被折叠批，否则摘批次放回、停止折叠（避免无效折叠越压越大）。
        const summaryTokens = estimateMessagesTokens([
          { role: 'system', content: summary } as ChatMessage,
        ]);
        if (summaryTokens >= batchTokens) {
          pool = [...batch, ...pool];
          logger.warn('compaction:tier3_fold_summary_not_smaller', {
            batchTokens,
            summaryTokens,
            batchMessages: batch.length,
          });
          break;
        }

        // M5（2026-10-06）：折叠区保留度探针（纯函数、无 LLM）—— 度量"摘要是否保留了被折叠批
        // 的关键实体"。不达标在记录处告警（阈值 DEFAULT_RETENTION_WARN_RATIO）。
        const batchRetention = measureRetention(
          batch
            .map((m) => (typeof m.content === 'string' ? m.content : ''))
            .join('\n'),
          summary
        );
        retentionResults.push(batchRetention);
        // P1-2（2026-11-04）：保留度不达标（或该批没有可度量的文本实体，典型是纯工具批）
        // ⇒ 把**结构化事实**（路径/命令）补在摘要后，避免低保留时把可复用的硬事实一起丢掉
        //（实测 ratio 0.007 / 2172→16）。摘要里已出现的事实不重复追加；
        // 事实块不得让摘要反超被折叠批（否则会触发"折叠无效果"），故先算 token 再定。
        let finalSummary = summary;
        const lowRetention =
          batchRetention.total > 0 &&
          batchRetention.ratio < DEFAULT_RETENTION_WARN_RATIO;
        const retentionUnmeasurable = batchRetention.total === 0;
        // B20/P1-A（2026-12-15 用户裁定）：极低保留（<0.1，含 0）拒绝该批 LLM 摘要，
        // 回退确定性结构化事实；无事实可回退则拒绝该批并标记失败（不注入空泛摘要）。
        const rejectLowRetention =
          batchRetention.total > 0 &&
          batchRetention.ratio < DEFAULT_RETENTION_REJECT_RATIO;
        if (rejectLowRetention) {
          const facts = extractStructuredFacts(batch);
          const fallbackBlock = renderStructuredFactsBlock(facts);
          if (fallbackBlock) {
            const fallbackTokens = estimateMessagesTokens([
              { role: 'system', content: fallbackBlock } as ChatMessage,
            ]);
            if (fallbackTokens < batchTokens) {
              finalSummary = fallbackBlock;
              factsInjected++;
              logger.warn('compaction:low_retention_rejected_fallback_facts', {
                sessionId: ctx.sessionId,
                retentionRatio: Number(batchRetention.ratio.toFixed(3)),
                retentionTotal: batchRetention.total,
                retentionRetained: batchRetention.retained,
                fallbackTokens,
              });
            }
          }
          if (finalSummary === summary) {
            pool = [...batch, ...pool];
            const message =
              `Tier3 批次摘要保留度过低（ratio=${batchRetention.ratio.toFixed(3)}，` +
              `${batchRetention.retained}/${batchRetention.total}），已拒绝该批摘要`;
            foldFailure.message = message;
            logger.warn('compaction:tier3_rejected_low_retention', {
              sessionId: ctx.sessionId,
              retentionRatio: Number(batchRetention.ratio.toFixed(3)),
              retentionTotal: batchRetention.total,
              retentionRetained: batchRetention.retained,
              batchMessages: batch.length,
            });
            break;
          }
        } else if (lowRetention || retentionUnmeasurable) {
          const facts = extractStructuredFacts(batch);
          const block = renderStructuredFactsBlock(facts, {
            alreadyPresentIn: summary,
          });
          if (block) {
            const withFacts = `${summary}\n\n${block}`;
            const withFactsTokens = estimateMessagesTokens([
              { role: 'system', content: withFacts } as ChatMessage,
            ]);
            if (withFactsTokens < batchTokens) {
              finalSummary = withFacts;
              factsInjected++;
              logger.info('compaction:structured_facts_injected', {
                sessionId: ctx.sessionId,
                retentionRatio: Number(batchRetention.ratio.toFixed(3)),
                retentionTotal: batchRetention.total,
                paths: facts.paths.length,
                commands: facts.commands.length,
                addedTokens: withFactsTokens - summaryTokens,
              });
            }
          }
        }
        folded.push(finalSummary);
        iteration++;

        // 目标窗口检查：head + 已折叠占位 + 未折叠 pool 已进入目标 → 停
        const assembledTokens = estimateMessagesTokens([
          ...headMessages,
          ...folded.map((f) => ({ role: 'user', content: f }) as ChatMessage),
          ...pool,
        ]);
        logger.debug('compaction:tier3_fold_progress', {
          iteration,
          batchTokens,
          foldedBatches: folded.length,
          poolMessages: pool.length,
          assembledTokens,
          targetTokens: FOLD_TARGET_TOKENS,
        });
        if (assembledTokens <= FOLD_TARGET_TOKENS) break;
      }

      // 一轮结束仍无任何批可折叠 → 无效果
      if (folded.length === 0) {
        logger.warn('compaction:tier3_no_fold', {
          beforeTokens,
          shadowedTokens,
          // 2026-12-06：区分"可折叠内容不足"与"折叠请求失败（如 provider 超时）"
          foldError: foldFailure.message,
        });
        // INV-EC-O2：一批都没折成且确有异常 ⇒ 结构化 failure，上层据此显示
        // 「压缩异常：<真实原因>」而不是「Tier1/2/3 均无效果」（真机据此误判）。
        if (foldFailure.message) {
          return {
            messages,
            applied: false,
            failure: {
              reason: 'exception',
              message: foldFailure.message,
              probePhase: null,
              elapsedMs: Date.now() - startedAt,
            },
          };
        }
        return { messages, applied: false };
      }

      // 构建压缩后消息：system prompts + 摘要（合并为单条 user）+ 未折叠残余
      const foldedContent = folded.join('\n\n');
      let compacted: ChatMessage[] = [
        ...headMessages,
        {
          // 2026-12-03：摘要消息必须带 id —— `deriveCompactionFold` 以"新增且有 id 的
          // 无 lastEventSeq 消息"识别压缩产物；无 id 会让 `context/compaction` 事件的
          // summary 恒为空（模型可见的 Tier3 摘要无法从事件重建）。
          id: `compaction-summary-${Date.now()}`,
          // 2026-12-06：结构化标记 —— 前端据此折叠为「历史摘要」（不当作助手回复渲染）
          metadata: { compactionSummary: true },
          // P1-1 修复（2026-08-27）：摘要注入 role 改为 user——原用 system 使摘要与
          // 主 system prompt 并列，部分模型只认最后一条 system → 输出规范
          // （think/response 格式）丢失、把思考当正文（"降智"）。历史摘要不是系统
          // 规范，以 user 消息注入并保留 `<system-info>` 标记供前端/模型识别。
          role: 'user',
          content: foldedContent,
        } as ChatMessage,
        ...pool,
      ];
      // C2 修复（压缩链路排查 2026-08-13）：确保尾部为 user 消息（与 SnipEngine 一致）。
      // 压缩结果尾部若为 assistant（如本轮 user 被 isTaskMessage 过滤），OpenAI/DeepSeek
      // 会返回 400 "Conversation ended with assistant message"。
      compacted = ensureTrailingUserMessage(compacted);

      // P2-1（2026-08-27）：压缩产物 tool 配对完整性——残留 pool 若含孤立的 tool_call/
      // tool_result（其配对消息已被折叠掉），模型收到"无配对的工具消息"会污染上下文
      // （重演"连续 assistant/空 assistant"空响应）。基于压缩后集合剥离孤立项。
      {
        const pairedCallIds = collectToolCallIds(compacted);
        compacted = stripUnpairedToolResults(compacted, pairedCallIds);
        const pairedResultIds = collectToolResultIds(compacted);
        compacted = stripUnpairedToolCalls(compacted, pairedResultIds);
        compacted = ensureTrailingUserMessage(compacted);
      }

      // ② 兜底校验：压缩后整体须小于压缩前全部消息（不能越压越大）
      const afterTokens = estimateMessagesTokens(compacted);
      if (afterTokens >= beforeTokens) {
        logger.warn('compaction:tier3_no_reduction', {
          beforeTokens,
          afterTokens,
          foldedBatches: folded.length,
        });
        return { messages, applied: false };
      }

      logger.info('compaction:tier3_applied_iterative', {
        beforeTokens,
        afterTokens,
        foldedBatches: folded.length,
        iterations: iteration,
        // P1-2：有多少批因保留度不达标而补挂了结构化事实（0 ⇒ 行为与改造前逐字一致）
        factsInjected,
      });

      // P1-16（2026-10-05）：迭代折叠为多次摘要调用——把各批 usage 累加后写入信封
      // （可重建整体用量）；一批都拿不到 ⇒ 各字段 undefined ⇒ **省略 usage**（不写空壳）。
      const summaryEnvelope: CompactionSummaryEnvelope = {
        model: summaryModel || ctx.model,
        routeSource: summaryRoute.source,
        ...(summaryRoute.reason
          ? { routeFallbackReason: summaryRoute.reason }
          : {}),
        maxTokens: 2560,
        structured: true,
      };
      if (
        usageCollector.promptTokens !== undefined ||
        usageCollector.completionTokens !== undefined ||
        usageCollector.totalTokens !== undefined
      ) {
        summaryEnvelope.usage = { ...usageCollector };
      }

      return {
        messages: compacted,
        applied: true,
        summaryEnvelope,
        // M5（2026-10-06）：跨批按实体总量加权聚合（无可测批次 ⇒ total=0/ratio=1 ⇒ 不告警）
        retention: mergeRetention(retentionResults),
      };
    } catch (err) {
      await handleError(err, { module: 'context:compaction', action: 'full' });
      // INV-EC-O2：异常也必须可归因（此前只返回 applied:false，上层误报"无效果"）
      return {
        messages,
        applied: false,
        failure: {
          reason: 'exception',
          message: err instanceof Error ? err.message : String(err),
          probePhase: null,
          elapsedMs: Date.now() - startedAt,
        },
      };
    }
  }

  /**
   * 检查压缩后是否仍超出预算（用于判断是否需要升到 Tier 3）
   * C7 收敛：评估统一走 UnifiedTokenTracker.checkBeforeRequest（异步）
   */
  private async isStillOverBudget(
    messages: ChatMessage[],
    ctx: CompactionContext,
    maxTokensOverride?: number
  ): Promise<boolean> {
    // 2026-12-21（session_mxwgk0nxb19b04f959）：分层工作集压缩（windowBasis=layer，
    // 决策 maxTokens=45000）下，Tier2 后实测 74,880 仍超 45,000；原实现用
    // `evaluateCompaction(messages, ctx)` 按 **model 窗口（128k）** 重评 ⇒ 误判「不超窗」
    // ⇒ 不升级 Tier3/后台压缩，只留下 still_over_budget_after_compaction 警告。
    // 分层口径传入本次决策的 maxTokens（与 1178 行告警同尺）按全量实测判定，遵守 INV-EC-B4 不跨尺；
    // model 口径保留原重评路径（兼容 tracker 口径与既有测试）。
    if (typeof maxTokensOverride === 'number' && maxTokensOverride > 0) {
      return estimateMessagesTokens(messages) > maxTokensOverride;
    }
    const decision = await this.evaluateCompaction(messages, ctx);
    if (decision.decision !== 'trigger') return false;
    // B19 P1-A（EC-B4）：`estimateLowerBound=true` 表示决策估值可能是尾部估算下界，
    // 不得直接据此升 Tier3；用全量估值 `estimateMessagesTokens` 实测校准后再判。
    if (!decision.estimateLowerBound) return true;
    if (decision.maxTokens <= 0) return true;
    return estimateMessagesTokens(messages) > decision.maxTokens;
  }

  /**
   * R1（2026-09-16）：折叠**单批**消息为结构化摘要（temperature 0.3 / max_tokens 2560）。
   * 摘要请求 = head system prompt + 被折叠批原始结构 + 压缩指令收尾（P1-1 KV 前缀复用）。
   * 失败（LLM 报错 / 返回空 / 超时 signal）返回 null，由调用方保留残余并停止折叠。
   *
   * P1-16（2026-10-05）：`usageCollector` 为可选的跨批用量累加器（返回类型保持
   * `string | null` 不变）；传入时把本批 provider usage 累加进去，供信封汇总。
   */
  private async _foldBatchSummary(
    aiService: { generate: Function },
    procs: {
      COMPACTION_USER_PROMPT: string;
      parseCompactionSummary: typeof ParseCompactionSummaryFn;
      renderCompactionSummary: typeof RenderCompactionSummaryFn;
    },
    headMessages: ChatMessage[],
    batch: ChatMessage[],
    ctx: CompactionContext,
    /** 2026-12-06（R1-4）：本批摘要使用的模型（空 ⇒ 回退 ctx.model） */
    summaryModel: string,
    signal?: AbortSignal,
    usageCollector?: CompactionUsageCollector,
    /**
     * 2026-12-06（INV-EC-O2）：失败原因**上报口**。
     *
     * 真机 `session_mxaxhbevc6e723c708`：Tier3 每批摘要都因 provider 超时失败
     * （`Gemini chat failed: The operation timed out.`），但 `runFullCompaction`
     * 只拿到 `null` ⇒ 返回 `applied:false` 且**无 failure** ⇒ 上层把"请求超时"
     * 误报成「Tier1/2/3 均无效果」。这里把真实错误写进 sink，供调用方结构化归因。
     */
    failureSink?: { message?: string }
  ): Promise<string | null> {
    // P2-2（2026-09-23）：本批摘要调用**也是一次请求**：发出前落 `request/start`
    // （reason='compaction'，与普通请求共用编号序列），结束后补请求级 `metric/timing`
    // （用量/延迟能拿才写）⇒ 此前完全不产请求级事件、区间无边界。
    const requestStartedAt = Date.now();
    // 2026-12-06（R1-4）：请求级事件与真实调用使用同一模型（摘要模型 ≠ 主模型时）
    const effectiveModel = (summaryModel || ctx.model || '').trim();
    if (!effectiveModel) {
      if (failureSink) {
        failureSink.message = 'empty model: compaction summary request blocked';
      }
      logger.warn('compaction:summary_model_empty', {
        sessionId: ctx.sessionId,
      });
      return null;
    }
    const requestCtx =
      effectiveModel === ctx.model ? ctx : { ...ctx, model: effectiveModel };
    const requestId = await this._reportRequestStart(requestCtx);
    let requestFinishReported = false;
    /** 闭合本请求区间（**恰好一次**；用量能拿才写，拿不到只写真实墙钟耗时） */
    const closeRequest = async (
      usage?: unknown,
      outcome: CompactionRequestOutcome = COMPACTION_REQUEST_OUTCOME.success
    ): Promise<void> => {
      if (requestFinishReported) return;
      requestFinishReported = true;
      await this._reportRequestFinish(requestCtx, requestId, {
        usage,
        durationMs: Date.now() - requestStartedAt,
        outcome,
      });
    };
    try {
      // R6（2026-09-21）：发请求前**兜底收敛配对** —— 保证任何切片都满足
      // "带 tool_calls 的 assistant 后面必须跟齐其 tool 结果"（含孤立 tool 消息），
      // 否则上游整请求 400（真机实证的 `tier3_fold_batch_error`）。
      const apiMessages: ChatMessage[] = sanitizeToolCallPairs([
        ...headMessages,
        ...batch,
        // 压缩指令收尾（作为最后 user 消息，与 deepseek-harness 的 COMPACTION_INSTRUCTION 一致）
        {
          role: 'user',
          content: ctx.focus
            ? `${procs.COMPACTION_USER_PROMPT}\n\n额外关注：${ctx.focus}`
            : procs.COMPACTION_USER_PROMPT,
        } as ChatMessage,
      ]);

      const response = await aiService.generate(
        apiMessages,
        effectiveModel || '',
        {
          // 超时治理：max_tokens 4096 → 2560——5 字段摘要上限共 ~1400 字（≈2000-2500 tokens），
          // 2560 足够且显著缩短 LLM 生成时间（4096 上限是浪费），降低 Tier3 超时概率
          temperature: 0.3,
          max_tokens: 2560,
          signal,
        }
      );

      // 完成侧：usage 取自 provider 原始返回（**能拿才写**；缺失/全 0 由宿主侧守卫处理）
      const responseUsage = (response as { usage?: unknown } | null | undefined)
        ?.usage;
      // P1-16：累加进跨批累加器（传入时），供 runFullCompaction 汇总写入信封
      if (usageCollector)
        accumulateCompactionUsage(usageCollector, responseUsage);
      await closeRequest(responseUsage, COMPACTION_REQUEST_OUTCOME.success);

      const raw = response.content?.trim();
      if (!raw) return null;

      // P2-15: 尝试解析结构化 JSON，成功则使用结构化渲染；失败回退纯文本摘录
      const structured = procs.parseCompactionSummary(raw);
      if (structured) {
        logger.debug('compaction:tier3_fold_structured', {
          fields: Object.entries(structured)
            .filter(([, v]) => v)
            .map(([k]) => k),
        });
        return procs.renderCompactionSummary(structured);
      }
      logger.debug('compaction:tier3_fold_fallback_text', {
        rawLength: raw.length,
        reason: 'parseCompactionSummary returned null',
      });
      return `[Previous conversation summary]\n${raw}`;
    } catch (err) {
      // 失败同样闭合区间（真实墙钟；用量未知 ⇒ 不写 tokens，不估不算）
      // P0-2 / B17：中止/超时与真实失败区分归因（与 request/end.outcome 枚举同源）
      await closeRequest(
        undefined,
        signal?.aborted
          ? COMPACTION_REQUEST_OUTCOME.aborted
          : COMPACTION_REQUEST_OUTCOME.error
      );
      // 单批折叠失败不整体回退——调用方保留残余并停止折叠（暂不需 handleError 上报主链路）
      // @ignore-catch: Tier3 所有批都失败时 runFullCompaction 走 applied:false；此处避免
      //  汇总多次 handleError 刷 ErrorTracker。
      // INV-EC-O2：真实失败原因交给调用方归因（否则上层只能看到"无效果"）。
      if (failureSink && !failureSink.message) {
        failureSink.message = err instanceof Error ? err.message : String(err);
      }
      logger.warn('compaction:tier3_fold_batch_error', {
        error: String(err),
        // 归因（C5）：`The operation was aborted` 既可能是 tier3 超时，也可能是上层取消；
        // 只记错误文本无法区分 ⇒ 显式带上 signal 状态与耗时。
        aborted: signal?.aborted === true,
        abortReason: signal?.aborted
          ? String(signal.reason ?? 'unspecified')
          : undefined,
        elapsedMs: Date.now() - requestStartedAt,
      });
      return null;
    }
  }

  /** P2-2：上报请求开始（未注入 reporter / 无 sessionId ⇒ no-op 返回 `undefined`；失败不阻断压缩） */
  private async _reportRequestStart(
    ctx: CompactionContext
  ): Promise<number | undefined> {
    if (!this.requestReporter || !ctx.sessionId) return undefined;
    try {
      return await this.requestReporter.start(ctx.sessionId, {
        model: ctx.model || undefined,
      });
    } catch (err) {
      // @ignore-catch — 观测失败不影响压缩主流程（CS03）
      logger.debug('compaction:request_start_report_failed', {
        sessionId: ctx.sessionId,
        error: String(err),
      });
      return undefined;
    }
  }

  /** P2-2：上报请求结束（用量/延迟，能拿才带；未注入 reporter / 无 sessionId ⇒ no-op） */
  private async _reportRequestFinish(
    ctx: CompactionContext,
    requestId: number | undefined,
    info: {
      usage?: unknown;
      durationMs?: number;
      outcome: CompactionRequestOutcome;
    }
  ): Promise<void> {
    if (!this.requestReporter || !ctx.sessionId) return;
    try {
      await this.requestReporter.finish(ctx.sessionId, requestId, info);
    } catch (err) {
      // @ignore-catch — 观测失败不影响压缩主流程（CS03）
      logger.debug('compaction:request_finish_report_failed', {
        sessionId: ctx.sessionId,
        error: String(err),
      });
    }
  }
}

/** 默认编排器实例 */
export const compactionOrchestrator = new CompactionOrchestrator();
