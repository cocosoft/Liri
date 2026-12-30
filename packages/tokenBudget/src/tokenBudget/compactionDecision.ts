/**
 * 压缩决策纯函数层（2026-12-10，P1 context 拆包从 `UnifiedTokenTracker` 抽出）
 *
 * **为什么拆**：`packages/context-engine` 的压缩编排需要 `CompactionDecision` /
 * `decideCompaction` / `evaluateCompactionFallback` / `getModelThresholds`，而
 * `UnifiedTokenTracker` 经 `TokenBudgetController` 间接依赖 app 的 `ai`（`PriceManager` /
 * `ModelContextCache`）⇒ 包无法独立编译。本文件只依赖本包 tokenizer + infra 窗口解析，
 * 是**零 app 依赖的叶子**；`UnifiedTokenTracker` 仍原样再导出，公开面不变。
 */
import { estimateMessagesTokens } from './tokenizer/TokenEstimator';
import { resolveContextWindow } from '@openliri/infra/utils/ContextWindowResolver';
import { UNIFIED_THRESHOLDS } from './thresholds';

// ==========================================
// 决策结果
// ==========================================

/**
 * 压缩决策 + **口径自解释**的体积快照（2026-11-18，G2 `token-accounting-unification.md` D3）。
 *
 * 旧形状 `beforeTokens` / `snapshot.tokens` **不含语义**（含不含 output、含不含校准因子看不出来），
 * 真机 `session_mwkthat73b80a6724f` 因此把"校准总量"当"输入 tokens"相减，得出 `savingPercent=-16.2%`。
 * 新形状把三种口径拆开，调用方**只能按语义取用**：
 * - 比较/节省率 → `rawInputTokens`（唯一比较单位）；
 * - 是否超窗/水位展示 → `ratio`；
 * - 展示"实际消耗水位" → `calibratedTotal`（不得再与输入 tokens 相减）。
 */
export interface CompactionDecision {
  decision: 'trigger' | 'warn' | 'skip';
  /** E1：原始 input tokens（tiktoken 估值，**唯一比较单位**） */
  rawInputTokens: number;
  /** E3：`rawInputTokens + outputReserve`（未校准） */
  uncalibratedTotal: number;
  /**
   * E4：`round(uncalibratedTotal × calibrationFactor)` —— 仅用于 `ratio` 与展示。
   * 下界场景（`estimateLowerBound=true`）下**钳制为不低于 `rawInputTokens`**：
   * 校准因子可能 <1，但真实输入不可能低于其下界（见 `decideCompaction`）。
   */
  calibratedTotal: number;
  /**
   * 下界标记：尾部估算触达 1× 窗口提前返回（D-232/D-233）⇒ `rawInputTokens` 是**下界**。
   * 为 true 时**不得**据此计算节省率（分子分母不同源会更失真），且决策必为 `trigger`
   * （反抖动连续压不动时除外）。
   */
  estimateLowerBound: boolean;
  maxTokens: number;
  ratio: number;
  /** issue #2616：本次决策计入的固定请求 overhead（工具定义等，不计入 messages 实测口径） */
  inputOverheadTokens?: number;
  /** 决策原因（如消息数兜底强制触发 / 反抖动跳过） */
  reason?: string;
}

// ==========================================
// 模型阈值
// ==========================================

/** 模型阈值映射：key 是模型前缀，值从 UNIFIED_THRESHOLDS 引用 */
const MODEL_THRESHOLD_PRESETS: Record<
  string,
  { warn: number; compact: number }
> = {
  default: {
    warn: UNIFIED_THRESHOLDS.WARNING,
    compact: UNIFIED_THRESHOLDS.CRITICAL,
  },
  'gemini-2.5': { warn: 0.85, compact: 0.95 },
  gemini: { warn: 0.85, compact: 0.95 },
  claude: {
    warn: UNIFIED_THRESHOLDS.WARNING,
    compact: UNIFIED_THRESHOLDS.CRITICAL,
  },
  'llama-local': { warn: 0.6, compact: 0.75 },
};

/** 最长前缀优先匹配 */
export function getModelThresholds(model: string): {
  warn: number;
  compact: number;
} {
  const sorted = Object.keys(MODEL_THRESHOLD_PRESETS).sort(
    (a, b) => b.length - a.length
  );
  const matched = sorted.find((k) => model.startsWith(k));
  return MODEL_THRESHOLD_PRESETS[matched || 'default'];
}

/** 消息数兜底阈值（C7 收敛：checkBeforeRequest 与 fallback 评估共享） */
const MESSAGE_COUNT_FALLBACK = 50;

/** 压缩决策的输入（已算好的口径值；判定本身不含 IO，便于单测钉住） */
export interface CompactionDecisionInput {
  /** E1：原始 input tokens（`estimateLowerBound=true` 时是**下界**） */
  rawInputTokens: number;
  /** E3：`rawInputTokens + outputReserve`（未校准） */
  uncalibratedTotal: number;
  /** 校准因子（调用方已处理非法值；>0） */
  calibrationFactor: number;
  /** 尾部估算触达 1× 窗口提前返回（D-232/D-233）⇒ `rawInputTokens` 是下界 */
  estimateLowerBound: boolean;
  maxTokens: number;
  thresholds: { warn: number; compact: number };
  messageCount: number;
  /** 反抖动判定结果（compact 档与"已超窗"分支都消费：连续压不动 ⇒ 明确 skip） */
  antiFlapping: boolean;
  /** issue #2616：固定请求 overhead（校准因子只作用于消息部分，不放大 overhead） */
  inputOverheadTokens?: number;
}

/**
 * 压缩决策的**唯一判定点**（纯函数）。
 *
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）根因修复：此前用
 * `round((下界输入 + 输出预留) × 校准因子)` 算 ratio，而校准因子**可能 <1**
 * （真实用量低于估算；`tokenCalibration` 允许 0.25–10）。现场
 * `rawInputTokens=128052 ≥ 窗口 128000`、`estimateLowerBound=true`、因子≈0.83
 * ⇒ `calibratedTotal=110064`、`ratio=0.86` ⇒ 误判 `warn`。
 * 后果：`warn` 档只跑 Tier1/2、不升级 Tier3 ⇒ 全量历史（实测 319k）永远压不回窗口，
 * 且每轮重复空转（`still_over_budget_after_compaction` / `rejected_no_reduction`）。
 *
 * 两条硬约束（下界不可被缩小）：
 * - `estimateLowerBound=true` ⇒ 真实输入 ≥ `rawInputTokens` ≥ 窗口 ⇒ **必 trigger**，
 *   且校准总量不得低于该下界；
 * - 精确估算（非下界）本身已 ≥ 窗口，同样 **必 trigger**（因子 <1 不能把"已超窗"修回阈值内）。
 * 例外：反抖动已判定"连续 N 次压不动" ⇒ 明确 skip 并保留 reason，不每轮空跑 Tier3。
 */
export function decideCompaction(input: CompactionDecisionInput): {
  decision: 'trigger' | 'warn' | 'skip';
  calibratedTotal: number;
  ratio: number;
  reason?: string;
} {
  // issue #2616：overhead 是加性固定开销，不参与校准因子乘法
  const overhead = Math.max(0, Math.round(input.inputOverheadTokens ?? 0));
  const messageUncalibrated = Math.max(0, input.uncalibratedTotal - overhead);
  const calibratedRaw =
    Math.round(messageUncalibrated * input.calibrationFactor) + overhead;
  // 下界不可被校准因子缩小（因子 <1 时 calibratedRaw 会低于真实下界）
  const calibratedTotal = input.estimateLowerBound
    ? Math.max(calibratedRaw, input.rawInputTokens)
    : calibratedRaw;
  const ratio = input.maxTokens > 0 ? calibratedTotal / input.maxTokens : 0;

  const overWindow =
    input.estimateLowerBound ||
    (input.maxTokens > 0 && input.rawInputTokens >= input.maxTokens);
  if (overWindow) {
    // 已确认超窗时仍尊重反抖动：连续 N 次压不动 ⇒ 明确 skip（留 reason），
    // 避免对"永远压不回窗口"的历史每轮空跑 Tier3（LLM 成本）。
    if (input.antiFlapping) {
      return {
        decision: 'skip',
        calibratedTotal,
        ratio,
        reason: 'anti-flapping: last compactions each saved < 10%',
      };
    }
    return {
      decision: 'trigger',
      calibratedTotal,
      ratio,
      reason: input.estimateLowerBound
        ? `input estimate is a lower bound >= context window (${input.rawInputTokens} >= ${input.maxTokens}); calibration cannot downscale a lower bound`
        : `raw input >= context window (${input.rawInputTokens} >= ${input.maxTokens})`,
    };
  }
  // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：**消息数只作软信号**。
  //
  // 旧实现：`messageCount > 50` 且 ratio ∈ (0.3, 0.5) ⇒ `trigger`。工具型会话每条
  // tool_call/tool_result 都是消息，消息数很容易突破 50，而 token 仅占窗口 30%–40%
  // ⇒ 每轮强制走完整压缩（含 Tier3 LLM）。真机实测：同一会话 161 次 trigger、
  // 150 次 Tier2 applied、5 次 Tier3 60s 超时，形成压缩抖动。
  //
  // 现口径（2026-12-27 Phase 38 进一步收口）：低水位消息数软信号**不再触发压缩**，
  // 仅 `skip` 并保留原因。此前返回 warn 会进入 cheap compaction 尝试（UI 展示“正在压缩历史”
  // 并可能清理/裁剪历史工具结果），用户打开/继续会话时感知为“默认压缩之前消息”；
  // 水位未达 warn 时无需任何压缩，等接近窗口再由常规 warn/trigger 档处理。
  if (
    input.messageCount > MESSAGE_COUNT_FALLBACK &&
    ratio > 0.3 &&
    ratio < input.thresholds.warn
  ) {
    if (input.antiFlapping) {
      return {
        decision: 'skip',
        calibratedTotal,
        ratio,
        reason:
          'anti-flapping: last compactions each saved < 10% (message-count soft signal)',
      };
    }
    return {
      decision: 'skip',
      calibratedTotal,
      ratio,
      reason: `message count ${input.messageCount} > ${MESSAGE_COUNT_FALLBACK} but token ratio ${(ratio * 100).toFixed(1)}% below warn — no compaction`,
    };
  }
  if (ratio >= input.thresholds.compact) {
    if (input.antiFlapping) {
      return {
        decision: 'skip',
        calibratedTotal,
        ratio,
        reason: 'anti-flapping: last compactions each saved < 10%',
      };
    }
    return { decision: 'trigger', calibratedTotal, ratio };
  }
  if (ratio >= input.thresholds.warn) {
    return { decision: 'warn', calibratedTotal, ratio };
  }
  return { decision: 'skip', calibratedTotal, ratio };
}

/**
 * 纯评估 fallback（C7 收敛）：无 UnifiedTokenTracker 实例时的同步兜底评估。
 * 与 checkBeforeRequest 共享判定函数（`decideCompaction`）与消息数兜底，
 * 仅不参与校准因子与反抖动状态。正常路径（调用方持有 unifiedTracker）不使用。
 */
export function evaluateCompactionFallback(
  messages: readonly { role?: string; content?: string | unknown }[],
  model: string
): CompactionDecision {
  const estimatedTotal = estimateMessagesTokens(messages);
  const limit = resolveContextWindow(model).tokens;
  const verdict = decideCompaction({
    rawInputTokens: estimatedTotal,
    uncalibratedTotal: estimatedTotal,
    calibrationFactor: 1,
    estimateLowerBound: false,
    maxTokens: limit,
    thresholds: getModelThresholds(model),
    messageCount: messages.length,
    antiFlapping: false,
  });
  return {
    decision: verdict.decision,
    rawInputTokens: estimatedTotal,
    uncalibratedTotal: estimatedTotal,
    calibratedTotal: verdict.calibratedTotal,
    estimateLowerBound: false,
    maxTokens: limit,
    ratio: verdict.ratio,
    reason: verdict.reason,
  };
}
