import { STATUS_TYPE } from '@shared/types';
// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * agentPreReasoning —— 每轮 reason 前的检查点 / 动态上限 / 工具轮内压缩（ReActToolLoop 拆分批 U-22/S1）
 *
 * **来源**：从 `ReActToolLoop.ts` 外移 `beforeReasoning`（284 行）与 `_sanitizeForNewTask`（84 行）。
 *
 * **职责（单一：一轮推理开始前把上下文与轮次预算调到可用状态）**：
 *   ① 新任务首轮清理旧任务残留（注入指令 + 探索类工具对）
 *   ② 动态轮次上限扩容 + 跨 run 预算内存写 + 收敛 steering（距上限 CONVERGE_WINDOW 轮）
 *   ③ 周期性检查点（每 5 轮）
 *   ④ 工具轮内上下文保护：分层窗口压缩（含 no_effect 指数退避）→ 统一评估压缩 →
 *      发送前兜底截断 + 配对清理 + 内存画像
 *   ⑤ 主会话预算触顶 ⇒ steering 注入收尾指令（X8）
 *
 * **行为等价**：日志文案/级别、阈值常数、退避公式、`.catch` 兜底与顺序**逐字未变**。
 */

import type { ChatMessage } from '@modules/ai';
import { configManager } from '@openliri/infra/config';
import { isContextMeterEnabled } from '@openliri/infra/config/contextMeterSetting';
import { isModelCompactionEnabled } from '@openliri/infra/config/modelCompactionSetting';
import { resolveContextWindow } from '@openliri/infra/utils/ContextWindowResolver';
import { compactionOrchestrator } from '@modules/context';
import { takeModelCompactionRequest } from '@modules/compaction';
import {
  commitCompactionToSession,
  type CompactionCommitHost,
} from './orchestrator/compactionCommit.js';
import { getMemoryPressureMonitor } from '@openliri/infra/monitoring';
import { EXTERNAL_FETCH_TOOLS } from '@modules/query';
import { getLogger } from '@openliri/infra/monitoring';
import {
  createFragment,
  FRAGMENT_KIND_FIELD,
  renderFragment,
} from '@modules/context';
import {
  buildTurnMeter,
  buildTurnMeterEventData,
  buildTurnMeterMessage,
} from '@modules/context-engine/meter/turnMeter';
import { injectMainSessionBudgetWrapUp } from '@modules/tasks';
import type { SteeringSource } from '@modules/session/types/eventPayloads';
import type { LiriEvent } from '@modules/session/types/events.js';
import type { ChatSession } from '@modules/session/types/session.js';

import { memProfile } from '@openliri/infra/monitoring/memProfile';
import { sanitizeApiMessages } from './services/context/messageSanitizer';
import { truncateApiMessages } from './services/context/contextTruncation';

const logger = getLogger('chat:reactToolLoop');

/** 分层窗口压缩的最小间隔（毫秒；`beforeReasoning` 独用） */
export const LAYER_COMPACT_MIN_INTERVAL_MS = 30_000;
/**
 * B19 P1-A（2026-12-15）：分层窗口触发的最小超限比例（5%）。
 * 旧实现仅 `estLayer > layerWindow` 即触发（真机 45080 vs 45000 只超 0.18% 就微压），
 * 导致"超 80 tokens → Tier1 微压 0.7% → 下一轮再触发"的高频抖动。
 */
export const LAYER_COMPACT_MIN_OVERFLOW_RATIO = 0.05;

/** B19 P1-A：分层窗口是否达到最小超限比例（纯函数，导出便于单测）。 */
export function shouldTriggerLayerCompaction(
  estimatedTokens: number,
  layerWindowTokens: number
): boolean {
  if (layerWindowTokens <= 0 || estimatedTokens <= layerWindowTokens) {
    return false;
  }
  return (
    (estimatedTokens - layerWindowTokens) / layerWindowTokens >=
    LAYER_COMPACT_MIN_OVERFLOW_RATIO
  );
}

/** 本簇读取/改写的循环状态（与宿主共享同一对象 ⇒ 就地改写即生效） */
export interface PreReasoningLoopState {
  messages: Record<string, unknown>[];
  toolTurnCount: number;
  consecutiveCompactNoEffect?: number;
  lastCompactRatio?: number;
  /**
   * S4/B2（2026-11-30）：本次「连续 no_effect」是否已告知过用户。
   * 同一连击只告知一次；压缩成功（计数清零）时一并复位。
   */
  noEffectNoticeEmitted?: boolean;
  /** 2026-11-21：上一次周期性检查点所在的工具轮次（用于"同轮重入不重复落盘"） */
  lastPeriodicCheckpointTurn?: number;
  /** P0-1（issue #1816）：上一次注入计量表的工具轮次（同轮重入不重复注入；run 级复位） */
  lastMeterTurn?: number;
}

export interface AgentPreReasoningDeps {
  sessionId: string;
  loopState: PreReasoningLoopState;
  /** 配置（`maxIterations` 会被动态扩容就地改写） */
  config: { maxIterations: number };
  /** 会话对象（检查点保存使用 messages/metadata/state） */
  session: ChatSession;
  saveCheckpointWithData: (
    sessionId: string,
    messages: unknown[],
    metadata: unknown,
    state: unknown,
    label: string,
    description: string,
    auto: boolean,
    tokenCount: number
  ) => Promise<unknown>;
  estimateMessagesTokens: (messages: Record<string, unknown>[]) => number;
  checkBeforeRequest: (
    messages: ChatMessage[],
    model: string
  ) => Promise<{
    decision: 'warn' | 'trigger' | 'skip';
    // G2（2026-11-18）：口径自解释（见 `token-accounting-unification.md` D3）
    rawInputTokens: number;
    uncalibratedTotal: number;
    calibratedTotal: number;
    estimateLowerBound: boolean;
    maxTokens: number;
    ratio: number;
  }>;
  options?: { model?: string; maxTokens?: number };
  queueSteering: (text: string, source: SteeringSource) => void;
  resolveDynamicMaxIterations: () => { max: number; breakdown: unknown };
  publishToolTurnBudget: () => void;
  isConvergeSteeringPrompted: () => boolean;
  setConvergeSteeringPrompted: (value: boolean) => void;
  /** R3（2026-12-08）：中期结论提示是否已注入（每会话 1 次） */
  isMidtermConclusionPrompted: () => boolean;
  setMidtermConclusionPrompted: (value: boolean) => void;
  getLastLayerCompactAt: () => number;
  setLastLayerCompactAt: (value: number) => void;
  /** 宿主静态阈值（单一来源仍在 `ReActToolLoop`；此处仅接收值） */
  consts: {
    convergeWindow: number;
    layerCompactBackoffCapMs: number;
    compactSteadyRatio: number;
    compactNoEffectSkipThreshold: number;
  };
  /**
   * S4/B2（2026-11-30，INV-EC-B2）：**压缩连续 no_effect 达阈值且占用吃紧**时的
   * 一次性告知（用户裁定：**告知但不中断**）。
   *
   * 只做"告知"（写事件 / 状态块 + 日志），不改变熔断、退避与截断行为；
   * 缺省 ⇒ 仅日志（单测 / 无事件面的嵌入场景）。写入实现见 `./compactionNotice`。
   */
  appendStreamEvent?: AppendStreamEvent;
  /** P0-1（issue #1816）：本轮循环启动时间（ms；计量表耗时用；缺失则省略耗时段） */
  startedAt?: number;
  /** P0-2（issue #1817）：模型请求压缩的提交宿主（缺失 ⇒ 不执行，避免事件/投影不一致） */
  compactionCommitHost?: CompactionCommitHost;
  /** P0-2（issue #1817）：执行前先 flush 已缓冲消息（确保 session.messages 含最新工具结果） */
  flushPendingPersists?: () => Promise<void>;
}

/**
 * R3（2026-12-08）：中期结论提示的预算比例。
 *
 * 真机 `session_mxene16h360a2fef4b`：第 1、2 回合都以 `max_turns` 收尾（30 轮上限），
 * 模型自述"用盘查仓库替代了回答问题" —— 判断题直到预算耗尽才产出结论。
 * 现于 60% 轮次注入一次"先给阶段结论"，与 `CONVERGE_WINDOW`（距上限 5 轮）分工：
 * 前者保证**中途有可交付结论**，后者保证**收尾不空转**。
 */
const MIDTERM_CONCLUSION_RATIO = 0.6;

/** R3：是否应注入中期结论（纯函数，导出供门禁用例）。 */
export function shouldInjectMidtermConclusion(input: {
  toolTurnCount: number;
  maxIterations: number;
  alreadyPrompted: boolean;
  convergePrompted: boolean;
}): boolean {
  if (input.alreadyPrompted || input.convergePrompted) return false;
  if (input.maxIterations <= 0) return false;
  return (
    input.toolTurnCount >=
    Math.ceil(input.maxIterations * MIDTERM_CONCLUSION_RATIO)
  );
}

/**
 * S4/B2：连续 no_effect 达阈值（且占用吃紧）时**告知一次**。
 *
 * 为什么要求"吃紧"：低占用会话里压缩被稳态跳过（计数保持 ≥ 阈值），但容量充足，
 * 此时打扰用户只会制造噪声（与 `isCompactionStalled` 的两条件口径一致）。
 * 为什么只告知一次：同一连击重复弹同一句没有信息增量；`progress`/压缩成功清零时复位。
 */
function maybeNotifyNoEffect(
  deps: AgentPreReasoningDeps,
  ratio?: number
): void {
  const count = deps.loopState.consecutiveCompactNoEffect ?? 0;
  if (count < deps.consts.compactNoEffectSkipThreshold) return;
  if (deps.loopState.noEffectNoticeEmitted) return;
  const effectiveRatio = ratio ?? deps.loopState.lastCompactRatio ?? 0;
  if (effectiveRatio < deps.consts.compactSteadyRatio) return;

  deps.loopState.noEffectNoticeEmitted = true;
  const percent = Math.round(effectiveRatio * 100);
  const message =
    `上下文压缩已连续 ${count} 次未生效（占用约 ${percent}%），` +
    '为继续推进后续将改用截断/降级，较早的完整历史可能被丢弃。' +
    '如需保留完整上下文，请新建会话或精简历史。';
  logger.warn('reactToolLoop:compact_no_effect_notice', {
    sessionId: deps.sessionId,
    consecutiveNoEffect: count,
    ratio: Number(effectiveRatio.toFixed(3)),
    toolTurn: deps.loopState.toolTurnCount,
  });
  recordCompactionIneffective(deps.appendStreamEvent, deps.sessionId, {
    consecutiveNoEffect: count,
    ratio: effectiveRatio,
    message,
  });
}

/** 仅接受有限非负数（`undefined`/NaN/Infinity/负数 ⇒ 视为缺失，不造值） */
function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * P0-1（2026-12-28 / issue #1816）：每轮上下文计量表注入（只报数字，不给建议）。
 *
 * 顺序契约（project_rules §1.6）：**先落 `context/meter` 事件成功，再 push 消息**；
 * 落盘失败/无事件通道 ⇒ 不注入（不产生不可重建的模型可见输入）。
 * 仅在工具循环内（`toolTurnCount > 0`，即该轮已有工具结果、还会有下一次模型调用）注入；
 * 同一工具轮只注入一次（同轮重入/校验重试不重复）。开关默认关（`settings.contextMeter`）。
 */
async function maybeInjectTurnMeter(
  deps: AgentPreReasoningDeps,
  meterEval?: { rawInputTokens?: number; maxTokens?: number }
): Promise<void> {
  if (!isContextMeterEnabled()) return;
  const turn = deps.loopState.toolTurnCount;
  if (turn <= 0 || deps.loopState.lastMeterTurn === turn) return;
  const append = deps.appendStreamEvent;
  if (!append) return;

  const model =
    typeof deps.options?.model === 'string'
      ? deps.options.model
      : typeof deps.session?.metadata?.model === 'string'
        ? deps.session.metadata.model
        : '';
  // 口径：优先用当前消息估算（与压缩决策同尺），回落压缩评估的原始输入；窗口走唯一解析器。
  const contextTokens =
    finiteNonNegative(deps.estimateMessagesTokens(deps.loopState.messages)) ??
    finiteNonNegative(meterEval?.rawInputTokens);
  const contextWindow =
    finiteNonNegative(meterEval?.maxTokens) ??
    finiteNonNegative(resolveContextWindow(model).tokens);

  const metadata = (deps.session?.metadata ?? {}) as Record<string, unknown>;
  const usage =
    metadata.tokenUsage && typeof metadata.tokenUsage === 'object'
      ? (metadata.tokenUsage as Record<string, unknown>)
      : undefined;
  const inputTokens = finiteNonNegative(usage?.inputTokens);
  const cachedTokens = finiteNonNegative(usage?.cacheReadTokens);
  const outputTokens = finiteNonNegative(usage?.outputTokens);
  let costUsd = finiteNonNegative(usage?.estimatedCostUsd);
  let costStatus: 'unknown' | 'estimated' | 'actual' =
    usage?.costStatus === 'estimated' || usage?.costStatus === 'actual'
      ? usage.costStatus
      : 'unknown';
  // 兼容未回写 tokenUsage 的旧会话：仅有 totalCost 时按估算口径展示成本（不造无依据成本）。
  if (costStatus === 'unknown') {
    const totalCost = finiteNonNegative(metadata.totalCost);
    if (totalCost !== undefined && totalCost > 0) {
      costUsd = totalCost;
      costStatus = 'estimated';
    }
  }
  const elapsedMs =
    typeof deps.startedAt === 'number'
      ? finiteNonNegative(Date.now() - deps.startedAt)
      : undefined;

  const meter = buildTurnMeter({
    turn,
    contextTokens,
    contextWindow,
    inputTokens,
    cachedTokens,
    outputTokens,
    costUsd,
    costStatus,
    elapsedMs,
  });
  if (!meter) return;

  const event: LiriEvent<'context/meter'> = {
    type: 'context/meter',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: deps.sessionId,
    data: buildTurnMeterEventData(meter),
  };
  try {
    const written = await append(deps.sessionId, event);
    if (!written || written.ok === false) return;
  } catch (err) {
    logger.warn('reactToolLoop:meter_event_write_failed', {
      sessionId: deps.sessionId,
      turn,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  deps.loopState.messages.push(
    buildTurnMeterMessage(meter) as unknown as Record<string, unknown>
  );
  deps.loopState.lastMeterTurn = turn;
}

/**
 * P0-2（2026-12-28 / issue #1817）：模型主动请求的受控压缩。
 *
 * 在工具批次收口后、下一轮 reason 前消费一次登记（`takeModelCompactionRequest`）：
 * 复用 `compactionOrchestrator.compactSessionInBackground`（强制 trigger + 模型摘要）
 * 与 `commitCompactionToSession`（事件化提交 `context/compaction{requestedBy:'model'}` +
 * 投影/metadata 持久化），再同步请求侧消息。未生效 ⇒ 写 failed 事件留痕（不阻断循环）。
 * 开关关闭 / 无提交宿主 ⇒ 不消费、不执行（避免静默半途改写）。
 */
async function maybeRunModelRequestedCompaction(
  deps: AgentPreReasoningDeps
): Promise<void> {
  if (!isModelCompactionEnabled()) return;
  const commitHost = deps.compactionCommitHost;
  const session = deps.session;
  if (!commitHost || !session) return;
  const request = takeModelCompactionRequest(deps.sessionId);
  if (!request) return;
  try {
    if (deps.flushPendingPersists) {
      await deps.flushPendingPersists();
    }
  } catch {
    // @ignore-catch — flush 失败仍尝试用当前 session.messages（CS03）
  }
  const model =
    typeof deps.options?.model === 'string'
      ? deps.options.model
      : typeof session.metadata?.model === 'string'
        ? session.metadata.model
        : '';
  const sessionMessages = (session.messages ?? []) as unknown as ChatMessage[];
  if (sessionMessages.length === 0) return;
  const rawInputTokens =
    finiteNonNegative(
      deps.estimateMessagesTokens(
        session.messages as unknown as Record<string, unknown>[]
      )
    ) ?? 0;
  const windowTokens =
    finiteNonNegative(resolveContextWindow(model).tokens) ?? 0;

  let applied = false;
  try {
    applied = await compactionOrchestrator.compactSessionInBackground(
      () => session.messages as unknown as ChatMessage[],
      (messages) => {
        session.messages = messages as unknown as ChatSession['messages'];
      },
      {
        model,
        sessionId: session.id,
        ...(request.focus ? { focus: request.focus } : {}),
      },
      {
        preEvaluated: {
          decision: 'trigger',
          rawInputTokens,
          uncalibratedTotal: rawInputTokens,
          calibratedTotal: rawInputTokens,
          estimateLowerBound: false,
          maxTokens: windowTokens,
          ratio: windowTokens > 0 ? rawInputTokens / windowTokens : 0,
          reason: 'model_requested',
        },
        ...(request.summary !== undefined
          ? { modelSummary: request.summary }
          : {}),
        commit: async (before, after, envelope) => {
          const res = await commitCompactionToSession({
            host: commitHost,
            session,
            beforeMessages: before,
            afterMessages: after,
            summaryEnvelope: envelope,
            requestedBy: 'model',
          });
          return res.committed;
        },
      }
    );
  } catch (err) {
    logger.warn('reactToolLoop:model_compaction_exception', {
      sessionId: deps.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    applied = false;
  }

  if (applied) {
    // 同步请求侧消息（模型摘要压缩把非 system 历史折叠为一条摘要消息）
    const compacted = session.messages as unknown as Array<{
      role?: unknown;
      content?: unknown;
    }>;
    deps.loopState.messages = compacted.map((m) => ({
      role: typeof m.role === 'string' ? m.role : 'user',
      content: m.content ?? '',
    }));
    logger.info('reactToolLoop:model_compaction_applied', {
      sessionId: deps.sessionId,
      model,
      messageCount: compacted.length,
    });
    return;
  }

  // 未生效（未缩减 / 压缩锁占用 / 反抖动冷却）：写 failed 事件如实留痕，不阻断循环
  try {
    await deps.appendStreamEvent?.(deps.sessionId, {
      type: 'context/compaction',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: deps.sessionId,
      data: {
        phase: 'failed',
        requestedBy: 'model',
        reason: 'no_effect',
        message:
          '模型请求的上下文压缩未生效（摘要未缩减上下文 / 压缩锁占用 / 反抖动冷却）',
        beforeTokens: rawInputTokens,
      },
    });
  } catch {
    // @ignore-catch — 失败事件落盘失败不阻断工具循环（CS03）
  }
}

/**
 * 骨架 hook：每轮 `reason` 前执行（P11 清理 → 动态上限 → 检查点 → 工具轮内压缩 → 预算收尾注入）。
 */
export async function runBeforeReasoning(
  deps: AgentPreReasoningDeps
): Promise<void> {
  // P11（2026-09-01）：新对话轮次（用户新消息）首轮清理旧任务残留——
  // 旧任务的 [STEERING] 求助指令 + 探索类工具结果会污染上下文，导致模型无视
  // 用户最新消息、继续旧任务（实测 seq 1247-1248 模型明确纠结后仍陷旧任务）。
  if (deps.loopState.toolTurnCount === 0) {
    sanitizeForNewTask(deps);
  }

  // 动态上限（2026-09-01）：任务越复杂（未完成 todo 越多），轮次上限越高，
  // 避免长程任务在基础阈值（默认 30 轮）被误杀截断。仅扩容不缩容，硬顶 500。
  // 缺陷 A/C 修复（2026-09-25）：续期速率与消耗 1:1、todo 项读扩容快照；
  // 跨 run 预算（2026-09-25，spec §3.5 最小变体）：额度按**任务累计消耗**算 ⇒ 续段不回退
  // 续期斜坡，但本段仍可再至硬顶（长任务可持续推进；无任务级总量上限）。
  const { max: dynamicMax, breakdown } = deps.resolveDynamicMaxIterations();
  if (dynamicMax > deps.config.maxIterations) {
    logger.info('reactToolLoop:dynamic_max_turns_expanded', {
      sessionId: deps.sessionId,
      base: deps.config.maxIterations,
      expanded: dynamicMax,
      toolTurn: deps.loopState.toolTurnCount,
      expansionBreakdown: breakdown,
    });
    deps.config.maxIterations = dynamicMax;
  }
  // 跨 run 预算：内存写（每轮，零 IO）—— 落盘节流见 `_publishToolTurnBudget` 注释
  deps.publishToolTurnBudget();

  // R3（2026-12-08）：预算 60% 时注入一次"中期结论"，避免判断题拖到 max_turns 才收口。
  if (
    shouldInjectMidtermConclusion({
      toolTurnCount: deps.loopState.toolTurnCount,
      maxIterations: deps.config.maxIterations,
      alreadyPrompted: deps.isMidtermConclusionPrompted(),
      convergePrompted: deps.isConvergeSteeringPrompted(),
    })
  ) {
    deps.setMidtermConclusionPrompted(true);
    deps.queueSteering(
      `已使用约 ${Math.round(MIDTERM_CONCLUSION_RATIO * 100)}% 的工具轮次（${deps.loopState.toolTurnCount} / ${deps.config.maxIterations}）。` +
        '请先用 3–5 行给出**当前结论**：已核实的事实（附证据）、仍未验证的项；' +
        '若还要继续，只补关键缺口，不要重新铺开检索。',
      'loop-guard'
    );
    logger.info('reactToolLoop:midterm_conclusion_injected', {
      sessionId: deps.sessionId,
      toolTurn: deps.loopState.toolTurnCount,
      maxIterations: deps.config.maxIterations,
    });
  }

  // R4（2026-09-16）：任务硬收敛——工具轮次距上限还剩 CONVERGE_WINDOW 轮时，注入强制
  // 收尾 steering。软收敛（非硬熔断多轮）：提示模型停止新探索、基于已掌握信息产出最终
  // 结论，避免长任务空转到被 max_tokens 截断才终止（截断常致输出被裁、任务半途而废）。
  // 锚定当前生效上限（动态扩容后），每会话仅注入 1 次。
  if (
    !deps.isConvergeSteeringPrompted() &&
    deps.config.maxIterations > 0 &&
    deps.loopState.toolTurnCount >=
      deps.config.maxIterations - deps.consts.convergeWindow
  ) {
    deps.setConvergeSteeringPrompted(true);
    deps.queueSteering(
      `⚠️ 你已接近本轮任务的最大工具轮次限制（当前 ${deps.loopState.toolTurnCount} / 上限 ${deps.config.maxIterations}），` +
        '剩余轮次不足，请停止新的探索/搜索。现在请直接基于已掌握的信息输出最终完整结论；' +
        '若部分关键数据确实缺失，请明确列出缺失项而非继续尝试获取，以便我后续补充。',
      'loop-guard'
    );
    logger.warn('reactToolLoop:converge_steering_injected', {
      sessionId: deps.sessionId,
      toolTurn: deps.loopState.toolTurnCount,
      maxIterations: deps.config.maxIterations,
    });
  }

  // 3. 周期性检查点：每 5 轮保存（失败不阻塞，对齐旧类 _savePeriodicCheckpoint）
  if (
    deps.loopState.toolTurnCount > 0 &&
    deps.loopState.toolTurnCount % 5 === 0 &&
    // 2026-11-21：同一工具轮次的**重入**（收尾提醒 / 空回复续接等守卫会再走一次本函数，
    // 但工具轮次没有前进）不再重复落盘 —— 否则同一 label 的检查点会被写两次。
    deps.loopState.lastPeriodicCheckpointTurn !== deps.loopState.toolTurnCount
  ) {
    deps.loopState.lastPeriodicCheckpointTurn = deps.loopState.toolTurnCount;
    try {
      const session = deps.session;
      await deps.saveCheckpointWithData(
        session.id,
        session.messages,
        session.metadata,
        session.state,
        `auto-round-${deps.loopState.toolTurnCount}`,
        `工具执行第 ${deps.loopState.toolTurnCount} 轮自动检查点`,
        true,
        deps.estimateMessagesTokens(
          session.messages as unknown as Record<string, unknown>[]
        )
      );
    } catch {
      // 检查点保存失败不影响执行（@ignore-catch）
    }
  }

  // 4. 工具轮内上下文保护（2026-08-23 修复）：
  //    消息随工具轮累积膨胀（LLM 回复 + 工具结果逐轮回填），而主流程压缩只在
  //    streamMessageFlow 首轮评估一次，工具轮内不再评估 → 长工具会话请求超限
  //    （实测 deepseek-v4-flash 1M 窗口请求 1.78M，OpenAI stream error 400）。
  //    每轮 reason 前对齐主流程：① 评估 → 超限压缩 loopState.messages（本轮 LLM 输入）
  //    ② 发送前兜底截断（压缩不足/未触发时丢弃旧消息，确保输入 ≤ 窗口 - 输出预留）。
  let meterEval: { rawInputTokens?: number; maxTokens?: number } | undefined;
  // P0-2（#1817）：模型主动请求的受控压缩——工具批次收口后、下一轮 reason 前执行
  try {
    await maybeRunModelRequestedCompaction(deps);
  } catch (err) {
    logger.warn('reactToolLoop:model_compaction_failed', {
      sessionId: deps.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const session = deps.session;
    const model = (deps.options?.model as string | undefined) ?? '';
    // 分层窗口压缩触发（2026-09-02，C 单轮长任务残留风险收口）：
    // 工具轮内压缩原按模型 ctx 触发（deepseek-v4-flash 1M → ~60-75% ≈ 600-750K），
    // 单轮长任务（无 user 边界、computePaginationPoint 禁止头部切窗）在该点之前
    // 上下文/构建分配已很大。此处估算超 REACT_LAYER_WINDOW_TOKENS（默认 45K，
    // 设 0 关闭）时提前对旧轮做分层压缩（Tier2 snip + 既有后台摘要链兜底），
    // 把单请求封顶在 ~45K 附近，降低重复构建/分配对 RSS 与 GC STW 的压力。
    // 经统一出入口（R05-012）
    const baseWindow = Number(
      configManager.env('REACT_LAYER_WINDOW_TOKENS', '45000')
    );
    // 内存水位 tick（工具轮边界驱动；零日志除非级别变化）
    getMemoryPressureMonitor().tick();
    // 压力（L1+）下收紧分层窗口（缩小工作集，OS kswapd 式提前收缩）
    const layerWindowTokens =
      baseWindow > 0
        ? getMemoryPressureMonitor().effectiveLayerWindow(baseWindow)
        : 0;
    // R2（2026-09-16）：路径①分层窗口压缩也接入 consecutiveCompactNoEffect 退避——
    // 基础 30s 间隔按 no_effect 次数指数（2^n，n 封顶 4）递增，上限 LAYER_COMPACT_BACKOFF_CAP，
    // 避免"context 恒超窗口 → 每 30s 必触 + 无退避"的高频空转白跑（no_effect 计数见 L467-479）。
    const layerNoEffect = deps.loopState.consecutiveCompactNoEffect ?? 0;
    const layerMinIntervalMs = Math.min(
      LAYER_COMPACT_MIN_INTERVAL_MS * (1 << Math.min(layerNoEffect, 4)),
      deps.consts.layerCompactBackoffCapMs
    );
    if (
      layerWindowTokens > 0 &&
      deps.loopState.messages.length > 0 &&
      Date.now() - deps.getLastLayerCompactAt() > layerMinIntervalMs
    ) {
      const estLayer = deps.estimateMessagesTokens(deps.loopState.messages);
      const overflowRatio =
        layerWindowTokens > 0
          ? (estLayer - layerWindowTokens) / layerWindowTokens
          : 0;
      if (shouldTriggerLayerCompaction(estLayer, layerWindowTokens)) {
        deps.setLastLayerCompactAt(Date.now());
        logger.warn('reactToolLoop:分层窗口压缩触发（提前压缩点）', {
          sessionId: session.id,
          toolTurn: deps.loopState.toolTurnCount,
          messageCount: deps.loopState.messages.length,
          estimatedTokens: estLayer,
          layerWindow: layerWindowTokens,
          overflowRatio: Number(overflowRatio.toFixed(3)),
          minOverflowRatio: LAYER_COMPACT_MIN_OVERFLOW_RATIO,
          // INV-EC-B4（2026-12-01）：**标明本次判定用的尺子** —— 分层工作集窗口，
          // 不是模型窗口；两把尺子不得相减/相除算节省率（节省率只用同一估值器的前后值）。
          windowBasis: 'layer',
        });
        // 反向信号（2026-09-02 v1.1 §3.2）：压力下窗口收紧导致同一任务内
        // 反复分层压缩（可能过度收紧/重做）→ 上报 monitor，60s 内 ≥2 次放宽窗口
        getMemoryPressureMonitor().recordReverseSignal(
          session.id,
          'react 分层窗口压缩触发'
        );
        // B19 P1-A（2026-12-15）：分层窗口只允许**确定性压缩**（Tier2 snip，毫秒级），
        // 不再同步升级 Tier3 LLM 摘要（真机单会话 Tier3 累计数分钟 / 60s 超时 9 次）。
        // Tier3 只由模型窗口真实超限驱动（由 streamMessageFlow / 后台压缩承担）。
        const layered = await compactionOrchestrator.compact(
          deps.loopState.messages as unknown as ChatMessage[],
          { model, sessionId: session.id },
          {
            skipTier3Sync: true,
            // INV-EC-B4：本次决策按分层窗口（layer）尺子
            windowBasis: 'layer',
            preEvaluated: {
              decision: 'trigger',
              // G2（2026-11-18）：口径自解释 —— 本处 estLayer 是原始 input 估值，
              // 不涉及校准因子（未走 tracker），三值同源。
              rawInputTokens: estLayer,
              uncalibratedTotal: estLayer,
              calibratedTotal: estLayer,
              estimateLowerBound: false,
              maxTokens: layerWindowTokens,
              ratio: layerWindowTokens > 0 ? estLayer / layerWindowTokens : 0,
            },
          }
        );
        if (layered.applied) {
          deps.loopState.messages = layered.messages as unknown as Record<
            string,
            unknown
          >[];
          deps.loopState.consecutiveCompactNoEffect = 0;
          deps.loopState.noEffectNoticeEmitted = false;
          logger.info('reactToolLoop:分层窗口压缩完成', {
            sessionId: session.id,
            toolTurn: deps.loopState.toolTurnCount,
            afterMessageCount: layered.messages.length,
          });
        } else {
          // R2（2026-09-16）：路径①压缩未生效也递增 no_effect —— 与路径②行为对齐，
          // 触发指数退避（见 L422-429），避免高频白跑；计数与路径②共享，稳态豁免判据见 L493-499。
          deps.loopState.consecutiveCompactNoEffect =
            (deps.loopState.consecutiveCompactNoEffect ?? 0) + 1;
          logger.warn('reactToolLoop:分层窗口压缩未生效（触发退避）', {
            sessionId: session.id,
            toolTurn: deps.loopState.toolTurnCount,
            consecutiveNoEffect: deps.loopState.consecutiveCompactNoEffect,
          });
          // S4/B2：达阈值且吃紧 ⇒ 告知一次（不中断；占用取上一轮实测比）
          maybeNotifyNoEffect(deps);
        }
      }
    }
    if (deps.loopState.messages.length > 0) {
      const evalResult = await deps.checkBeforeRequest(
        deps.loopState.messages as unknown as ChatMessage[],
        model
      );
      meterEval = {
        rawInputTokens: evalResult.rawInputTokens,
        maxTokens: evalResult.maxTokens,
      };
      // 压缩失败暂停续接（2026-09-22）：记录本轮**实测**占用比 —— `onIncompleteTurn`
      // 据此区分"压不动且吃紧"（该停续接）与"低占用会话里的输出截断"（该照常续接）。
      deps.loopState.lastCompactRatio = Number(evalResult.ratio ?? 0);
      if (evalResult.decision !== 'skip') {
        const ratio = Number(evalResult.ratio ?? 0);
        // R2（2026-09-16）：压缩稳态豁免——上下文占用远低于模型窗口（容量充足）且压缩已连续 no_effect，
        // 说明当前场景"压不动但也没有爆窗风险"；跳过本轮压缩尝试，避免每轮白跑全量 token 重估/大请求构造。
        const steadySkip =
          ratio < deps.consts.compactSteadyRatio &&
          (deps.loopState.consecutiveCompactNoEffect ?? 0) >=
            deps.consts.compactNoEffectSkipThreshold;
        if (steadySkip) {
          logger.info('reactToolLoop:compact_steady_state_skip', {
            sessionId: session.id,
            ratio: Number(ratio.toFixed(3)),
            // INV-EC-B4：本判定按**模型窗口**（`checkBeforeRequest` 的 maxTokens）算占用比
            windowBasis: 'model',
            windowTokens: evalResult.maxTokens,
            calibratedTotal: evalResult.calibratedTotal,
            consecutiveNoEffect: deps.loopState.consecutiveCompactNoEffect,
            toolTurn: deps.loopState.toolTurnCount,
          });
        } else {
          logger.info('reactToolLoop:工具轮内压缩评估触发', {
            sessionId: session.id,
            decision: evalResult.decision,
            // INV-EC-B4：本判定按**模型窗口**（不是 45K 分层窗口）
            windowBasis: 'model',
            rawInputTokens: evalResult.rawInputTokens,
            calibratedTotal: evalResult.calibratedTotal,
            maxTokens: evalResult.maxTokens,
            ratio: Number(evalResult.ratio.toFixed(3)),
            messageCount: deps.loopState.messages.length,
            toolTurn: deps.loopState.toolTurnCount,
          });
          const compactResult = await compactionOrchestrator.compact(
            deps.loopState.messages as unknown as ChatMessage[],
            { model, sessionId: session.id },
            { skipTier3Sync: true, preEvaluated: evalResult }
          );
          if (compactResult.applied) {
            deps.loopState.messages =
              compactResult.messages as unknown as Record<string, unknown>[];
            deps.loopState.consecutiveCompactNoEffect = 0;
            deps.loopState.noEffectNoticeEmitted = false;
            logger.info('reactToolLoop:工具轮内上下文压缩完成', {
              sessionId: session.id,
              beforeTokens: evalResult.rawInputTokens,
              afterMessageCount: compactResult.messages.length,
              toolTurn: deps.loopState.toolTurnCount,
            });
          } else if (compactResult.noopReason === 'protected_only') {
            // 2026-12-26（Phase 34）：warn 阶段仅剩受保护小结果属预期无操作，
            // 不计 no_effect、不触发用户告知（否则每轮刷屏「压缩无效」）。
            logger.debug('reactToolLoop:compact_protected_noop', {
              sessionId: session.id,
              toolTurn: deps.loopState.toolTurnCount,
              ratio: Number(evalResult.ratio.toFixed(3)),
            });
          } else {
            deps.loopState.consecutiveCompactNoEffect =
              (deps.loopState.consecutiveCompactNoEffect ?? 0) + 1;
            // S4/B2：达阈值且吃紧 ⇒ 告知一次（不中断；本轮有同源实测比）
            maybeNotifyNoEffect(deps, evalResult.ratio);
          }
        }
      }
      // 兜底：无论压缩是否生效，发送前强制截断（估算超窗口-输出预留才截断，否则零开销早退）
      await truncateApiMessages(
        deps.loopState.messages as unknown as Record<string, unknown>[],
        evalResult.maxTokens,
        new Map([[session.id, session]]),
        session.id,
        (deps.options?.maxTokens as number | undefined) ?? undefined
      );
      // PAIR-GUARD（2026-08-30）：发送前无条件配对清理——truncateApiMessages 未超限时
      // 早退（不执行内部 sanitize），历史残留/事件派生可能产生"assistant tool_calls 无配对
      // tool 消息"→ OpenAI 400 "insufficient tool messages following tool_calls"。
      // 删除不完整 assistant 而非补占位，保守且与 OpenAI 配对约束一致（sanitize 幂等）。
      sanitizeApiMessages(
        deps.loopState.messages as unknown as Record<string, unknown>[]
      );
      // 内存画像（MEM_PROFILE=1）：压缩评估/截断后采样，观察工具轮消息累积对
      // RSS/堆的影响（排查 agentic 运行期 RSS 2-4.4GB 尖峰与 GC STW）
      memProfile('react-toolloop:presend', {
        sessionId: session.id,
        toolTurn: deps.loopState.toolTurnCount,
        messageCount: deps.loopState.messages.length,
      });
    }
  } catch {
    // 压缩/截断失败不阻断工具循环（@ignore-catch，CS03）
  }

  // X8（2026-09-23，Spec §5.5）：**主会话预算触顶 ⇒ 下一轮请求前经 steering 注入收尾指令**。
  // 一个**独立的、幂等的检查**（与 compression / token 预算决策无关，不改其既有行为）：
  // - **开销极小**：读库一次；该会话无"已触顶且尚未报告"的目标 ⇒ 立即返回；
  // - **幂等**：认领走 `budget_limit_reported_at` 的单条条件 UPDATE（`changes` 判首次）
  //   ⇒ 至多注入一次，跨进程/重启亦然（不用内存 flag）；
  // - **形态 = steering**：正文进 `steeringQueue`，骨架在**下一轮 reason 前**注入
  //   （`ReActLoop` 的 steering 消费点）⇒ 正是"下一轮请求前"，且**不主动发起新请求**（软停）。
  try {
    await injectMainSessionBudgetWrapUp({
      sessionId: deps.sessionId,
      steer: (text) => deps.queueSteering(text, 'budget'),
    });
  } catch (err) {
    // @ignore-catch — 收尾注入属"意图面"，读库/注入失败不得中断本轮推理（CS03）
    logger.warn('reactToolLoop:budget_wrapup_inject_failed', {
      sessionId: deps.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // P0-1（issue #1816）：每轮上下文计量表——尾部追加（压缩/截断/配对清理之后、最末一条）。
  try {
    await maybeInjectTurnMeter(deps, meterEval);
  } catch (err) {
    // @ignore-catch — 计量表属辅助输入，失败不得中断工具循环（CS03）
    logger.warn('reactToolLoop:meter_inject_failed', {
      sessionId: deps.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * P11（2026-09-01）：新对话轮次首轮清理旧任务残留——解决"用户发新消息，模型仍按
 * 旧任务执行"（实测：模型 thinking 已看到"升级 CLI"新要求，但因旧任务上下文 +
 * [STEERING] 求助指令主导，行动上继续旧任务探索）。
 * 1) 移除注入指令残留（旧任务求助指令干扰）——按结构化标记 `FRAGMENT_KIND_FIELD`
 *    判别（`system`/`steering`/`meter`），**不再**匹配 `[STEERING]`/`[SYSTEM]` 前缀字符串；
 * 2) 成对移除探索类工具（skill_view/glob/grep/web_fetch 等）的 assistant(tool_calls)
 *    + tool 结果——旧任务探索结果污染上下文（首轮时这些均为历史残留，无当前轮配对）；
 * 3) 若清理过旧任务残留，注入任务切换提示（最新用户指令优先）。
 * 注：普通对话文本/非探索类工具结果完整保留；注入提示本轮生效，下次新消息清理时移除。
 */
export function sanitizeForNewTask(deps: AgentPreReasoningDeps): void {
  const msgs = deps.loopState.messages;
  const cleaned: Record<string, unknown>[] = [];
  let skipExplorePair = false; // 正在跳过一组探索类工具结果
  let removedCount = 0;
  for (const m of msgs) {
    // 1) 移除系统注入指令残留（CS02：按**结构化标记**判别，禁止前缀字符串匹配）
    //    标记 `FRAGMENT_KIND_FIELD` 由所有注入指令的 push 点（本文件 4 处 + onSteering，
    //    以及 cross-loop 的 TAORLoop 注入点）写入；前缀口径变化不再影响本判别。
    const fragmentKind = m[FRAGMENT_KIND_FIELD];
    if (
      m.role === 'user' &&
      (fragmentKind === 'system' ||
        fragmentKind === 'steering' ||
        fragmentKind === 'meter')
    ) {
      removedCount++;
      continue;
    }
    // 2) 成对移除探索类工具的 assistant(tool_calls) + 后续 tool 结果
    if (
      m.role === 'assistant' &&
      Array.isArray(m.tool_calls) &&
      m.tool_calls.length > 0
    ) {
      const names = m.tool_calls.map(
        (tc) =>
          (tc as { function?: { name?: string }; name?: string }).function
            ?.name ??
          (tc as { name?: string }).name ??
          ''
      );
      if (names.length > 0 && names.every((n) => EXTERNAL_FETCH_TOOLS.has(n))) {
        skipExplorePair = true;
        removedCount++;
        continue;
      }
    }
    if (m.role === 'tool') {
      if (skipExplorePair) {
        removedCount++;
        continue; // 跳过配对 tool 结果
      }
    } else {
      skipExplorePair = false;
    }
    cleaned.push(m);
  }

  if (removedCount > 0) {
    deps.loopState.messages = cleaned;
    deps.loopState.messages.push({
      role: 'user',
      content: renderFragment(
        createFragment({
          kind: 'system',
          text: '请以最新一条用户消息为准重新规划当前任务；之前工具循环中未完成的工作仅在与最新消息直接相关时继续，否则忽略，不要重复执行旧任务步骤。',
        })
      ),
      [FRAGMENT_KIND_FIELD]: 'system',
    });
    logger.info('reactToolLoop:new_task_sanitized', {
      sessionId: deps.sessionId,
      removedCount,
      remainingMessages: deps.loopState.messages.length,
    });
  }
}

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S4/B2（2026-11-30，INV-EC-B2）：压缩连续 no_effect 的**用户可见告知**（事件写入）。
 *
 * 为什么独立成模块：`ReActToolLoop.ts` 受 R04-001（单文件 ≤2000 行）硬限、**禁止净增**；
 * 判定（何时告知）在 `agentPreReasoning`，写入（事件 + 状态块）收在此处，
 * 主循环只留一行依赖装配。
 *
 * 两条事件：
 * - `context/compaction{phase:'failed', reason:'no_effect'}`：结构化事实（可对账）；
 * - `assistant/status`（statusType='truncated'）：派生为对话内状态块（用户可见）。
 * 写失败不阻断推理（CS03），仅告警。
 */

const compactionNoticeLogger = getLogger('chat:compactionNotice');

/** 一次「压缩无效」告知的入参（与 `notifyCompactionIneffective` 同形） */
export interface CompactionIneffectiveInfo {
  consecutiveNoEffect: number;
  ratio: number;
  message: string;
}

/** 事件写入面（宿主 `appendStreamEvent` 的窄形状） */
export type AppendStreamEvent = (
  sessionId: string,
  event: LiriEvent
) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;

/**
 * 写入「压缩连续无效」告知事件。
 *
 * @param append 宿主事件写入（缺失 ⇒ 不写，调用方已记 warn）
 */
export function recordCompactionIneffective(
  append: AppendStreamEvent | undefined,
  sessionId: string,
  info: CompactionIneffectiveInfo
): void {
  if (!append) return;
  const envelope = {
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId,
  } as const;
  void append(sessionId, {
    ...envelope,
    type: 'context/compaction',
    data: {
      phase: 'failed',
      reason: 'no_effect',
      message: info.message,
      noEffectCount: info.consecutiveNoEffect,
    },
  }).catch(() => {
    // @ignore-catch — 告知事件写失败不阻断推理（熔断/退避行为不变）
    compactionNoticeLogger.warn('compactionNotice:append_failed', {
      sessionId,
      consecutiveNoEffect: info.consecutiveNoEffect,
      ratio: Number(info.ratio.toFixed(3)),
    });
  });
  void append(sessionId, {
    ...envelope,
    type: 'assistant/status',
    data: { content: info.message, statusType: STATUS_TYPE.TRUNCATED },
  }).catch(() => {
    // @ignore-catch — 可见状态块写失败不影响主链（同上）
  });
}
