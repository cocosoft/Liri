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
 * preSendContextProtection — 流式发送前的上下文保护辅助（streamMessageFlow 拆分）
 *
 * R04-001 治理：streamMessageFlow 超 800 行，将发送前保护/诊断日志/错误校准
 * 抽离至此。职责：
 *  1. logTokenSnapshot — 压缩前/压缩后 token 诊断日志
 *  2. applyPreSendProtection — 发送前估算截断 + 精确截断 + 工具预算检查
 *  3. logInferenceUsage — 推理完成"估算 vs 真实 usage"对比日志
 *  4. applyErrorCalibration — 400 context 超限错误 → 自动回写 DB 校准
 */

import { STATUS_TYPE } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import { configManager } from '@openliri/infra/config';
import { enterPhase, exitPhase } from '@openliri/infra/diagnostics';
import {
  estimateMessagesTokens,
  estimateMessagesTokensCooperative,
} from '@modules/ai';
import {
  resolveMaxContextTokens,
  resolveEffectiveTurnModel,
  isLocalLlmEndpoint,
} from '../services/ChatHelper';
import { truncateByPreciseTokens } from '../services/context/contextTruncation';
import {
  parsePromptTokensFromError,
  parseContextOverflowSignal,
  calibrateContextWindow,
} from '@modules/context';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import type { LiriEventMap } from '@modules/session/types/eventPayloads.js';
import type { StreamMessageOptions } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ToolDefinition } from '@modules/ai';
// R16：日预算改为**进程共享单例**（与 TAORLoop 闸门同源），定义在 query/DailyBudgetManager。
import { getDailyBudget } from '@modules/query/DailyBudgetManager.js';
import { estimateAttachmentsTokens } from '@modules/query/attachmentBudget.js';
import { estimateTurnCostUsd } from '@modules/query/modelPricingAdapter.js';
import { evaluateTurnUsdPreflight } from '@modules/query/turnUsdPreflight.js';
import { feature } from '@openliri/kernel';
import {
  checkDailyBudget,
  formatBudgetExhausted,
} from '@modules/query/dailyBudgetGate.js';
// R16 硬阻断：预算耗尽时抛业务异常（§1.9 业务异常必须 throw new AppError）
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

const logger = getLogger('chat:streamFlow');

/**
 * T3-7：`waive-once` 事务预检的**输出 token 保守估计**（调用方未显式给 max_tokens 时）。
 * 仅用于预占欠账，实际金额在 `recordUsdUsage()` 落账时替换。
 */
const WAIVER_PRECHECK_OUTPUT_TOKENS = 4096;

/**
 * 2026-10-20（外部建议 ②，`FEATURE_USD_TURN_PREFLIGHT`）：轮次 USD 前置判定。
 *
 * 金额轨档位按**已结算**判定（`_computeState` 在 USD 下 `projectedUsed === usedUsd`）⇒
 * 单轮可穿透上限。开启开关后，用「当前模型价 × 本轮估算（含附件字节折算的 token）」
 * 在发模型前判一次；越界即释放本轮预扣并抛 `DAILY_BUDGET_EXCEEDED`（与既有拒发同码，
 * 上层呈现口径一致）。**默认开；`FEATURE_USD_TURN_PREFLIGHT=false` 即逐字回退现状。**
 */
function enforceTurnUsdPreflight(input: {
  sessionId: string;
  model: string | undefined;
  maxTokens: number | undefined;
  inputTokens: number;
  unit: 'usd' | 'tokens';
  usedUsd: number;
  limitUsd: number;
  dailyBudget: ReturnType<typeof getDailyBudget>;
}): void {
  if (!feature('USD_TURN_PREFLIGHT') || input.unit !== 'usd') return;

  const costModel = input.model ?? 'unknown';
  const estimate = estimateTurnCostUsd(costModel, {
    inputTokens: input.inputTokens,
    outputTokens: input.maxTokens ?? WAIVER_PRECHECK_OUTPUT_TOKENS,
  });
  const preflight = evaluateTurnUsdPreflight({
    unit: 'usd',
    usedUsd: input.usedUsd,
    limitUsd: input.limitUsd,
    estimatedCostUsd: estimate.costUsd,
  });
  logger.info('streamMessage:budget — 轮次 USD 前置判定', {
    sessionId: input.sessionId,
    model: costModel,
    estimatedCostUsd: estimate.costUsd,
    unknownModel: estimate.unknownModel,
    usedUsd: input.usedUsd,
    limitUsd: input.limitUsd,
    projectedPercent: preflight.projectedPercent,
    reject: preflight.reject,
  });
  if (!preflight.reject) return;

  input.dailyBudget.settleFor(input.sessionId, 0);
  throw new AppError(
    `本轮预估金额将使每日额度超额（已用 $${input.usedUsd.toFixed(4)} + 本轮预估 $${estimate.costUsd.toFixed(4)} > 上限 $${input.limitUsd.toFixed(4)}），为避免超额，本次未调用模型。请明日再试，或调高每日预算上限。`,
    ErrorCategory.RESOURCE,
    ErrorSeverity.MEDIUM,
    'DAILY_BUDGET_EXCEEDED',
    {
      sessionId: input.sessionId,
      usedUsd: input.usedUsd,
      limitUsd: input.limitUsd,
      estimatedCostUsd: estimate.costUsd,
    }
  );
}

/** 压缩前/压缩后 token 诊断日志（仅 info 级，前端日志面板按 streamMessage:token 过滤） */
export async function logTokenSnapshot(
  label: string,
  sessionId: string,
  model: string,
  apiMessages: Record<string, unknown>[]
): Promise<void> {
  // 2026-08-19 根因①修复：大列表同步估算会阻塞事件循环，改用协作式分批估算
  logger.info(`streamMessage:token — ${label}`, {
    sessionId,
    model,
    messageCount: apiMessages.length,
    estimateTokens: await estimateMessagesTokensCooperative(apiMessages),
  });
}

/** S4/B3：截断归因（与事件载荷同一联合，不另立第二份） */
type ContextTruncationReason = NonNullable<
  LiriEventMap['context/compaction']['truncateReason']
>;

/**
 * S4/B3（2026-11-30，INV-EC-B3）：把一次有损截断落成
 * `context/compaction{phase:'truncated'}`。
 *
 * 为什么集中在这里：`streamMessageFlow` 受 R04-001 函数行数棘轮约束（只许缩小），
 * 事件拼装 + 失败告警放调用点会把主生成器再撑大；统一收在发送前保护模块，
 * 主流程只留一行调用。写失败不阻断发送（截断已发生），但必须留下可见告警。
 */
async function appendContextTruncatedEvent(params: {
  host: ChatOrchestratorHost;
  sessionId: string;
  beforeTokens: number;
  afterTokens: number;
  droppedMessages: number;
  reason: ContextTruncationReason;
  message: string;
}): Promise<void> {
  const appendResult = await params.host.appendStreamEvent(params.sessionId, {
    type: 'context/compaction',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: params.sessionId,
    data: {
      phase: 'truncated',
      beforeTokens: params.beforeTokens,
      afterTokens: params.afterTokens,
      droppedMessages: params.droppedMessages,
      truncateReason: params.reason,
      message: params.message,
    },
  });
  if (!appendResult.ok) {
    logger.warn('streamMessage:truncated_event_failed', {
      sessionId: params.sessionId,
      reason: appendResult.reason ?? 'unknown',
    });
  }
}

/**
 * S4/B3：`compactContext()` 透出的截断记录 ⇒ 事件 + **用户可见状态块**。
 *
 * 返回状态块由调用方 `yield`（主流程保持薄）；无记录时调用方不应调用本函数
 * （无丢弃 ⇒ 不产生噪音）。
 */
async function recordContextTruncation(params: {
  host: ChatOrchestratorHost;
  sessionId: string;
  record: {
    beforeTokens: number;
    afterTokens: number;
    droppedMessages: number;
    reason: ContextTruncationReason;
  };
}): Promise<ChatStreamChunk> {
  const { record } = params;
  const message =
    `上下文已截断：丢弃 ${record.droppedMessages} 条消息` +
    `（${record.beforeTokens.toLocaleString()} → ${record.afterTokens.toLocaleString()} tokens，原因 ${record.reason}）`;
  logger.warn('compaction:truncated — 压缩不足，已显式截断', {
    sessionId: params.sessionId,
    droppedMessages: record.droppedMessages,
    beforeTokens: record.beforeTokens,
    afterTokens: record.afterTokens,
    reason: record.reason,
  });
  await appendContextTruncatedEvent({
    host: params.host,
    sessionId: params.sessionId,
    beforeTokens: record.beforeTokens,
    afterTokens: record.afterTokens,
    droppedMessages: record.droppedMessages,
    reason: record.reason,
    message,
  });
  return {
    type: 'status',
    statusType: STATUS_TYPE.TRUNCATED,
    content: message,
    sessionId: params.sessionId,
  } as ChatStreamChunk;
}

/**
 * 前端可见性（2026-08-19，2026-11-30 外移以缩小 `runStreamMessage`）：
 * 压缩"完成"状态块**仅当**预压缩未生效、且本次兜底压缩确实生效并节省 >0 时才发，
 * 避免双份"上下文已压缩"噪声。外移到本模块用于满足 R04-001 函数行数棘轮（只许缩小）。
 */
function* yieldCompactionDoneStatus(params: {
  preCompacted: boolean;
  applied: boolean;
  savedPercent: number;
  beforeTokens: number;
  afterTokens: number;
  sessionId: string;
}): Generator<ChatStreamChunk> {
  if (params.preCompacted || !params.applied || params.savedPercent <= 0) {
    return;
  }
  yield {
    type: 'status',
    statusType: STATUS_TYPE.COMPACTION,
    phase: 'done',
    content: `上下文已压缩: ${params.beforeTokens.toLocaleString()} → ${params.afterTokens.toLocaleString()} tokens（节省 ${params.savedPercent}%）`,
    sessionId: params.sessionId,
  } as ChatStreamChunk;
}

/**
 * 上下文状态块统一出口（S4/B3 有损截断 + 压缩完成）。
 *
 * 外移动机：`runStreamMessage` 受 R04-001 函数行数棘轮约束（**只许缩小**）；
 * 主生成器只留一行 `yield*`，两个状态块的判据与文案收在此处。
 */
export async function* yieldContextStatus(params: {
  host: ChatOrchestratorHost;
  sessionId: string;
  preCompacted: boolean;
  compactInfo: {
    applied: boolean;
    savedPercent: number;
    beforeTokens: number;
    afterTokens: number;
    truncated?: {
      beforeTokens: number;
      afterTokens: number;
      droppedMessages: number;
      reason: ContextTruncationReason;
    };
  };
}): AsyncGenerator<ChatStreamChunk> {
  if (params.compactInfo.truncated) {
    yield await recordContextTruncation({
      host: params.host,
      sessionId: params.sessionId,
      record: params.compactInfo.truncated,
    });
  }
  yield* yieldCompactionDoneStatus({
    preCompacted: params.preCompacted,
    ...params.compactInfo,
    sessionId: params.sessionId,
  });
}

/**
 * S4/B3：发送前截断的**显式留痕**（估算 / 精确两条路径共用）。
 *
 * 为什么在调用点测量：`truncateApiMessages` / `truncateByPreciseTokens` 是共用工具函数
 * （多入口、拿不到事件日志），在发送前这一处统一观测"前后 token / 条数"最小且同源。
 * 无内容减少 ⇒ 不落事件（避免噪音）。
 */
async function recordPresendTruncation(params: {
  host: ChatOrchestratorHost;
  sessionId: string;
  reason: 'presend_estimate' | 'presend_precise';
  beforeTokens: number;
  beforeCount: number;
  apiMessages: Record<string, unknown>[];
}): Promise<void> {
  const afterTokens = estimateMessagesTokens(params.apiMessages);
  if (afterTokens >= params.beforeTokens) return;
  const droppedMessages = Math.max(
    0,
    params.beforeCount - params.apiMessages.length
  );
  const message =
    `发送前上下文截断（${params.reason}）：丢弃 ${droppedMessages} 条消息` +
    `（${params.beforeTokens} → ${afterTokens} tokens）`;
  logger.warn('streamMessage:presend_truncated — 发送前已显式截断', {
    sessionId: params.sessionId,
    reason: params.reason,
    droppedMessages,
    beforeTokens: params.beforeTokens,
    afterTokens,
  });
  await appendContextTruncatedEvent({
    host: params.host,
    sessionId: params.sessionId,
    beforeTokens: params.beforeTokens,
    afterTokens,
    droppedMessages,
    reason: params.reason,
    message,
  });
}

export interface PreSendProtectionParams {
  host: ChatOrchestratorHost;
  apiMessages: Record<string, unknown>[];
  toolDefinitions: ToolDefinition[];
  activeClient: {
    getProviderId(): string;
    getBaseUrl?(): string;
    /** provider 级默认模型（resolveEffectiveTurnModel 第 2 步；缺省则跳过） */
    getConfiguredModel?(): string | undefined;
  };
  options?: StreamMessageOptions;
  session: ChatSession;
}

/**
 * 发送前上下文保护：
 *  1. 估算截断（truncateApiMessages，以模型窗口为上限）
 *  2. llama.cpp 精确截断（/tokenize 真实计数，目标 = 窗口 × 0.6）
 *  3. 工具定义预算检查（tools schema 渲染进 prompt，小窗口超限时移除）
 * 返回是否因工具超预算而移除了工具定义。
 *
 * **可能抛出**（R16 硬阻断，2026-10-09）：日预算耗尽（`locked` / 本轮估算越界）时
 * 抛 `AppError('DAILY_BUDGET_EXCEEDED')` ⇒ 调用方**不得**发起模型请求。
 */
export async function applyPreSendProtection(
  params: PreSendProtectionParams
): Promise<boolean> {
  enterPhase('presend:build');
  try {
    const {
      host,
      apiMessages,
      toolDefinitions,
      activeClient,
      options,
      session,
    } = params;
    // 窗口/估价类归属（2026-09-27）：自发轮次不带 options.model ⇒ 空模型会让
    // resolveMaxContextTokens 回落硬编码 128k（按错误窗口截断）。此处按请求侧同源链
    // 解析一次本轮实际模型（只读，零额外模型调用），供下方窗口/截断判定复用。
    const turnModel = await resolveEffectiveTurnModel({
      explicitModel: options?.model,
      client: activeClient,
      sessionId: session.id,
    });
    const sendCtxLimit = resolveMaxContextTokens(turnModel);
    let toolsCleared = false;

    // 1) 估算截断：以 resolveMaxContextTokens 为上限截断旧消息
    if (sendCtxLimit > 0) {
      const beforeTokens = estimateMessagesTokens(apiMessages);
      const beforeCount = apiMessages.length;
      await host.truncateApiMessages(
        apiMessages,
        sendCtxLimit,
        session.id,
        options?.maxTokens
      );
      await recordPresendTruncation({
        host,
        sessionId: session.id,
        reason: 'presend_estimate',
        beforeTokens,
        beforeCount,
        apiMessages,
      });
    }

    // 2) llama.cpp 精确截断：/tokenize 真实计数（估算低估根治）。
    //    只要 baseUrl 存在即执行，truncateByPreciseTokens 内部先探测 /tokenize 端点，
    //    远程 API 无该端点时自动跳过（一次探测请求，无副作用）。
    const baseUrl = (
      activeClient as unknown as { getBaseUrl?: () => string }
    ).getBaseUrl?.();
    logger.info('streamMessage:precise_truncate_check', {
      sessionId: session.id,
      model: turnModel ?? 'unknown',
      providerId: activeClient.getProviderId(),
      baseUrl: baseUrl ?? '',
    });
    if (baseUrl && sendCtxLimit > 0) {
      const beforeTokens = estimateMessagesTokens(apiMessages);
      const beforeCount = apiMessages.length;
      await truncateByPreciseTokens(
        apiMessages,
        baseUrl,
        Math.floor(sendCtxLimit * 0.6)
      );
      await recordPresendTruncation({
        host,
        sessionId: session.id,
        reason: 'presend_precise',
        beforeTokens,
        beforeCount,
        apiMessages,
      });
    }

    // 3) 工具定义 token 预算检查（根治 15903 > 8192 的最终一环）：
    //    /tokenize 只统计 messages content，但发送请求还带 tools——llama.cpp 的 chat template
    //    会把工具 schema 渲染进 prompt（实测占 ~12K tokens），小窗口下是 context 爆炸真正主因。
    //    工具 JSON 用 /tokenize 精确计算（估算会低估，导致漏判不移除）。
    const msgTokens = await estimateMessagesTokensCooperative(
      apiMessages as { role?: string; content?: string | unknown }[]
    );
    // 8.4④（2026-09-16）：发送前上下文占用预警——对齐 AutoCompact 阈值提前量（85% 预警），
    // 只预警不改变行为，前端日志面板按 streamMessage:token 过滤即可观测"发送前已逼近窗口"。
    if (sendCtxLimit > 0) {
      const ratio = msgTokens / sendCtxLimit;
      if (ratio >= 0.85) {
        logger.warn('streamMessage:token — 发送前上下文占用接近窗口（预警）', {
          sessionId: session.id,
          model: turnModel ?? 'unknown',
          estimateTokens: msgTokens,
          ctxLimit: sendCtxLimit,
          ratioPct: Math.round(ratio * 100),
        });
      }
    }
    // 8.4④（2026-09-16）：每日预算前置检查（S3 后硬闸门=金额轨；Token 轨只观测）。
    // R16（2026-10-09，用户裁定「升级为硬阻断」）：**超限即拒发** —— 预算耗尽（`locked`）
    // 或本轮估算将越界（`projected ≥ 上限`）时，**不发起模型调用**：先释放本轮预扣，再抛
    // 业务异常（`DAILY_BUDGET_EXCEEDED`）。上层 `CoreAPIImpl.chatStream` 的 catch 会把该
    // 异常 message **原样**作为流式 `error` 块呈现给用户（非静默失败）。
    // 余下 `report_only`（≥80% 但未越界）保持原样：仅告警、放行。
    // G-1（2026-10-11）：判定收敛到**闸门单一收口** `checkDailyBudget()`（自含估算）—— 该函数
    // **无副作用**，可被工具循环**逐轮**复用（"超额才拦"的根因是循环内不复检）。
    // R16 原子预留：判定取**预扣前**口径；随后把本轮估算**预扣**入在途，使并发的预检立刻
    // 看到该预留（闭合 check→record 窗口）。告警日志沿用**预扣前**的 mode（保持既有可观测口径）。
    const dailyBudget = getDailyBudget();
    const budgetMode = dailyBudget.getMode();
    // 阶段 1.3（通道治理，2026-10-12）：**富媒体字节 → 预算预留**（防富媒体绕过日预算硬闸门）。
    // 口径（2026-10-12 收口订正）：取 `options.images` —— 这是**唯一**真正贯通到 `streamMessage`
    // 且携带 `size` 的入参（前端 → `ChatRequest.images` → `CoreAPIImpl.chatStream` → 此处）。
    // 取证：图片字节**不进** `apiMessages`（`StreamPipeline.registerImages()` 只把"图片路径文本"追加
    // 进最后一条 user 消息、并把路径登记给 `ImageContextService`）⇒ 其开销**不计入** `msgTokens`
    // 估算，正是本预留要补的口子（**不是**重复计数）。
    // 缺 size ⇒ 0（不臆造）。见 `query/attachmentBudget.ts`。
    const attachmentTokens =
      estimateAttachmentsTokens(options?.images) +
      // T1-6（2026-10-13）：渠道入站的**附件字节口径**（专用入参；此前通道附件完全在预留之外）。
      estimateAttachmentsTokens(options?.attachmentSizes);
    const reservedTokens = msgTokens + attachmentTokens;
    const decision = checkDailyBudget({
      sessionId: session.id,
      estimatedTokens: reservedTokens,
    });
    const reservation = dailyBudget.reserveFor(session.id, reservedTokens);

    // T3-7（2026-10-17，用户裁定「改为事务预检」）：`waive-once` 放行轮在真正发模型前，
    // 用当前模型价表估算金额并预占为 pending debt；实际用量落账时用实际值替换（不做双记）。
    if (
      decision.allowed &&
      budgetMode.mode === 'locked' &&
      dailyBudget.hasActiveWaiver()
    ) {
      const costModel = turnModel ?? 'unknown';
      const estimate = estimateTurnCostUsd(costModel, {
        inputTokens: reservedTokens,
        outputTokens: options?.maxTokens ?? WAIVER_PRECHECK_OUTPUT_TOKENS,
      });
      const precheck = dailyBudget.preAuthorizeWaiverUsd(
        session.id,
        estimate.costUsd
      );
      logger.info('streamMessage:budget — waive-once 事务预检', {
        sessionId: session.id,
        model: costModel,
        estimatedCostUsd: estimate.costUsd,
        unknownModel: estimate.unknownModel,
        reservedUsd: precheck.reservedUsd,
      });
    }
    if (budgetMode.mode !== 'normal') {
      logger.warn('streamMessage:budget — 每日预算前置检查', {
        sessionId: session.id,
        model: turnModel ?? 'unknown',
        todayUsed: budgetMode.todayUsed,
        projectedUsed: budgetMode.projectedUsed,
        dailyLimit: budgetMode.dailyLimit,
        estimateThisRound: reservedTokens,
        attachmentTokens,
        reservedProjected: reservation.projected,
        ratioPct: Math.round(budgetMode.percentUsed * 100),
      });
    }
    if (!decision.allowed) {
      // 释放本轮预扣：拒绝发送 ⇒ 在途不得残留（否则污染后续判定）
      dailyBudget.settleFor(session.id, 0);
      throw new AppError(
        `${formatBudgetExhausted(decision.snapshot)}，为避免超额，本次未调用模型。请明日再试，或调高每日预算上限。`,
        ErrorCategory.RESOURCE,
        ErrorSeverity.MEDIUM,
        'DAILY_BUDGET_EXCEEDED',
        {
          sessionId: session.id,
          todayUsed: decision.snapshot.used,
          dailyLimit: decision.snapshot.limit,
          projectedUsed: reservation.projected,
          estimateThisRound: msgTokens,
        }
      );
    }
    // 2026-10-20（外部建议 ②，`FEATURE_USD_TURN_PREFLIGHT` **默认开**）：**轮次 USD 前置判定**。
    // 金额轨档位按已结算判定 ⇒ 单轮可穿透上限；开启后用「当前模型价 × 本轮估算（含附件字节）」
    // 提前拒发。回退：`FEATURE_USD_TURN_PREFLIGHT=false` ⇒ 不新增任何拒绝路径（逐字等价现状）。
    // 判定体外移成 `enforceTurnUsdPreflight()`（保持本函数复杂度不增长）。
    enforceTurnUsdPreflight({
      sessionId: session.id,
      model: turnModel,
      maxTokens: options?.maxTokens,
      inputTokens: reservedTokens,
      unit: budgetMode.unit,
      usedUsd: budgetMode.used,
      limitUsd: budgetMode.dailyLimit,
      dailyBudget,
    });
    if (toolDefinitions.length > 0) {
      const toolsJson = JSON.stringify(toolDefinitions);
      let toolsTokens = estimateMessagesTokens([
        { role: 'system' as const, content: toolsJson },
      ]);
      const normBase = baseUrl?.replace(/\/v1\/?$/, '');
      // /tokenize 仅本地 llama.cpp 服务提供；远程 API 发起会 401/404
      // （R 修复 2026-08-13：对 api.deepseek.com 的探测产生 20+ 次 401 噪音）
      if (normBase && isLocalLlmEndpoint(normBase)) {
        try {
          const res = await fetch(`${normBase}/tokenize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: toolsJson }),
            signal: AbortSignal.timeout(5000),
          });
          if (res.ok) {
            const data = (await res.json()) as { tokens?: unknown[] };
            if (Array.isArray(data.tokens)) toolsTokens = data.tokens.length;
          }
        } catch {
          // @ignore-catch: 精确计算失败保留估算值
        }
      }
      const budget = resolveToolBudget(sendCtxLimit, options?.maxTokens);
      if (msgTokens + toolsTokens > budget) {
        logger.warn(
          'streamMessage:tools — 工具定义超出上下文预算，发送时移除',
          {
            sessionId: session.id,
            model: turnModel ?? 'unknown',
            msgTokens,
            toolsTokens,
            budget,
            toolCount: toolDefinitions.length,
          }
        );
        toolDefinitions.length = 0;
        toolsCleared = true;
      }
    }

    return toolsCleared;
  } finally {
    exitPhase('presend:build');
  }
}

/**
 * 工具定义预算（2026-12-04，真机 `session_mx750bpp9ba2bf2918` 根因修复）。
 *
 * 旧判定 = `窗口 × 0.6`：估算偏高时会**误删工具定义** ⇒ 模型无工具可用、只回一次正文
 *（该会话实测估算 84,889 / 真实 27,920，窗口 128k ⇒ 误判超预算）。
 *
 * 新判定 = 「消息 + 工具」必须装进 **窗口 − 输出预留** 才保留工具：
 * - 输出预留取 `maxTokens` 与 10% 窗口的较大者（未提供 maxTokens 时仍留 10%）；
 * - 消息已由前面的 `truncateApiMessages` 压到窗口内 ⇒ 此处只在"加工具后确实装不下"时移除；
 * - 小窗口（如 8k）仍需移除 12k 的工具集，语义不变。
 */
export function resolveToolBudget(
  sendCtxLimit: number,
  maxOutputTokens?: number
): number {
  const outputReserve = Math.max(
    maxOutputTokens ?? 0,
    Math.floor(sendCtxLimit * 0.1)
  );
  return Math.max(0, sendCtxLimit - outputReserve);
}

/**
 * 估算工具定义占用的 token（与发送前预算判定同口径）。
 *
 * 2026-10-19（X-06）：诊断日志此前只估算 `apiMessages`，漏掉 tools schema
 * ⇒ 真实 input 含 tools 时出现 191% 的**假偏差**。此处收敛为单一口径。
 */
export function estimateToolsTokens(
  toolDefinitions: readonly unknown[]
): number {
  if (!toolDefinitions || toolDefinitions.length === 0) return 0;
  return estimateMessagesTokens([
    { role: 'system' as const, content: JSON.stringify(toolDefinitions) },
  ]);
}

/**
 * 推理完成诊断：发送前估算 vs 发送后 API 返回真实 usage（inputTokens/prompt_tokens 兼容）。
 * 闭环对比估算是否贴近真实，判断截断/压缩是否真正把输入压到窗口内。
 *
 * 估算口径 = messages + tools（`tools` 缺省 0，兼容旧调用方）。
 */
export async function logInferenceUsage(
  sessionId: string,
  model: string,
  finalResponse: { usage?: Record<string, number> } | null,
  apiMessages: Record<string, unknown>[],
  toolDefinitions: readonly unknown[] = []
): Promise<void> {
  const usageRec = finalResponse?.usage as Record<string, number> | undefined;
  const actualInputTokens =
    usageRec?.inputTokens ?? usageRec?.prompt_tokens ?? 0;
  const actualOutputTokens =
    usageRec?.outputTokens ?? usageRec?.completion_tokens ?? 0;
  // 2026-08-19 根因①修复：post-stream 全量估算改为协作式，避免收尾仍卡事件循环
  const estimatedMessagesTokens =
    await estimateMessagesTokensCooperative(apiMessages);
  const estimatedToolsTokens = estimateToolsTokens(toolDefinitions);
  const estimatedTokens = estimatedMessagesTokens + estimatedToolsTokens;
  logger.info('streamMessage:token — 推理完成（估算 vs 真实）', {
    sessionId,
    model,
    estimatedTokens,
    estimatedMessagesTokens,
    estimatedToolsTokens,
    actualInputTokens,
    actualOutputTokens,
    diff: actualInputTokens - estimatedTokens,
    pctError:
      estimatedTokens > 0
        ? Math.round(
            ((actualInputTokens - estimatedTokens) / estimatedTokens) * 100
          )
        : 0,
  });
}

/**
 * 错误校准（400 context 超限时）：
 *  - 提取真实 n_prompt_tokens 与发送前估算对比（量化估算偏差）
 *  - 提取服务端真实 n_ctx 自动回写 DB（全 provider 通用，一次 400 后永久自校正）
 */
export async function applyErrorCalibration(
  genErr: unknown,
  apiMessages: Record<string, unknown>[],
  sessionId: string,
  model?: string
): Promise<void> {
  const errMsg = genErr instanceof Error ? genErr.message : String(genErr);
  const actualPromptTokens = parsePromptTokensFromError(errMsg);
  if (actualPromptTokens !== null) {
    const estimated = estimateMessagesTokens(apiMessages);
    logger.warn('streamMessage:token — 上下文溢出校准（真实 vs 估算）', {
      sessionId,
      actualPromptTokens,
      estimatedTokens: estimated,
      diff: actualPromptTokens - estimated,
      pctError:
        estimated > 0
          ? Math.round(((actualPromptTokens - estimated) / estimated) * 100)
          : 0,
    });
  }
  const ctxLimit = parseContextOverflowSignal(errMsg);
  if (ctxLimit !== null && ctxLimit > 0 && model) {
    await calibrateContextWindow(model, ctxLimit);
  }
}

/**
 * 推理结束诊断：打印最终 raw response，确认是否存在 tool_calls
 * （排查"模型只输出 thinking 不调用工具"：contentLength=0 + toolCallCount=0 即为 think-only）
 */
export function logFinalRawResponse(
  sessionId: string,
  finalResponse: unknown
): void {
  // 防御：finalResponse 可能为 undefined（模型空响应/迭代结果缺失时 result.value 为 undefined），
  // as 断言不改变运行时值，直接访问 rawResp.tool_calls 会崩溃（undefined is not an object）
  const rawResp =
    finalResponse != null && typeof finalResponse === 'object'
      ? (finalResponse as Record<string, unknown>)
      : null;
  if (!rawResp) {
    logger.warn('streamMessage:推理结束 raw response 为空', { sessionId });
    return;
  }
  const toolCallsArr = Array.isArray(rawResp.tool_calls)
    ? (rawResp.tool_calls as Array<{ name?: string; id?: string }>)
    : [];
  logger.info('streamMessage:推理结束 raw response', {
    sessionId,
    hasToolCalls: toolCallsArr.length > 0,
    toolCallCount: toolCallsArr.length,
    toolCallNames: toolCallsArr.map((tc) => tc.name),
    toolCallsRaw: rawResp.tool_calls ?? null,
    finishReason:
      rawResp.finishReason ??
      rawResp.finish_reason ??
      rawResp.stop_reason ??
      null,
    contentLength:
      typeof rawResp.content === 'string'
        ? rawResp.content.length
        : Array.isArray(rawResp.content)
          ? rawResp.content.length
          : 0,
    contentPreview:
      typeof rawResp.content === 'string'
        ? rawResp.content.slice(0, 300)
        : null,
    stopReason: rawResp.stop_reason ?? null,
  });
}

/**
 * 流式循环统计（streamMessageFlow 跨重试轮次统计，避免在主文件内散落计数变量）
 */
export interface StreamLoopStats {
  llmStart: number;
  chunks: number;
  thinking: number;
  firstLatency: number | null;
}

export function createStreamLoopStats(): StreamLoopStats {
  return { llmStart: 0, chunks: 0, thinking: 0, firstLatency: null };
}

/** 每轮 LLM 调用前重置统计 */
export function beginStreamLoop(stats: StreamLoopStats): void {
  stats.llmStart = Date.now();
  stats.chunks = 0;
  stats.thinking = 0;
  stats.firstLatency = null;
}

/** 每个 chunk 计数 + 首 chunk 延迟记录 */
export function countStreamChunk(
  stats: StreamLoopStats,
  isThinking: boolean
): void {
  if (stats.firstLatency === null) {
    stats.firstLatency = Date.now() - stats.llmStart;
  }
  if (isThinking) stats.thinking++;
  else stats.chunks++;
}

/** 流式循环结束统计日志 */
export function logStreamLoopDone(
  stats: StreamLoopStats,
  sessionId: string,
  finishReason: string,
  toolCallCount: number,
  extra?: {
    model?: string;
    retryCount?: number;
    accumulatedContentLength?: number;
  }
): void {
  logger.info('streamMessage:流式循环完成', {
    sessionId,
    model: extra?.model ?? 'unknown',
    retryCount: extra?.retryCount ?? 0,
    textChunkCount: stats.chunks,
    thinkingChunkCount: stats.thinking,
    firstChunkLatencyMs: stats.firstLatency ?? -1,
    totalLlmMs: Date.now() - stats.llmStart,
    accumulatedContentLength: extra?.accumulatedContentLength ?? 0,
    finishReason,
    toolCallCount,
  });
}
