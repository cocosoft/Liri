/**
 * 压缩执行结果与失败归因（**纯类型 leaf**，2026-11-08）
 *
 * 从 `CompactionOrchestrator` 拆出：`tier3Timeout` 需要 `CompactionOutcome`，
 * 而编排器又 import `tier3Timeout` ⇒ 形成 `CompactionOrchestrator ↔ tier3Timeout` 循环
 * （CI `madge --circular` 基线 0，阻断）。类型下沉到本文件后，两者都只依赖这里。
 *
 * 公开面不变：`CompactionOrchestrator` 仍 re-export 这些类型。
 */

import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import type { RetentionResult } from './retentionProbe';

/**
 * P1-2（2026-08-27）：摘要调用信封——记录 Tier3 摘要生成的模型调用信息，
 * 使一次摘要请求可从日志/事件重建（对标 dsh compaction/summary 的
 * provider/model/maxTokens/usage + llmStreamCall 标记）。
 */
export type CompactionSummaryRouteSource =
  | 'configured'
  | 'answered'
  | 'fallback';

export interface CompactionSummaryEnvelope {
  /** 摘要调用使用的模型名 */
  model: string;
  /** #2909：折叠前原始轨迹归档路径（仅路径索引，不注入全文） */
  archivePath?: string;
  /** #2909：归档对应的 seq 区间 */
  archiveSeqRange?: { from: number | null; to: number | null };
  /** 2026-12-25：路由来源（configured summary 任务 / answered-route / fallback） */
  routeSource?: CompactionSummaryRouteSource;
  /** 路由回退原因（配置路由为空/解析失败时给出） */
  routeFallbackReason?: string;
  /** 生成上限（max_tokens） */
  maxTokens?: number;
  /** 摘要调用的 token 使用（provider 返回） */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  /** 是否使用了结构化 5 字段摘要（false = 回退纯文本） */
  structured: boolean;
}

/**
 * B3-3（2026-09-23）：压缩**失败**的结构化归因。
 *
 * **为什么需要**：压缩失败（`_doCompact` 抛异常）此前只有一个 `applied:false` 返回值 ——
 * 与"决策 skip / 压缩无效果"**无法区分** ⇒ 调用方（如 `StreamPipeline.compactContext`）
 * 把失败记成 `compaction:skipped`，随后静默走截断兜底：**失败不可见、不可归因**
 * （方案 §5 B3-3「今日实测本会话 2 次 `phase=failed` 后走截断」）。
 *
 * 本结构让失败**可被上层感知**（返回值）+ **可归因**（`probePhase` 与 loopProbe 的
 * `compaction:orchestrate` 相位打通）；**兜底行为不变**（仍返回 `applied:false`，调用方
 * 照旧走截断）。
 */
export interface CompactionFailure {
  /** 失败原因码（机器可读枚举，禁止按文案判别 —— CS02） */
  reason: 'exception';
  /** 原始错误信息（诊断用） */
  message: string;
  /** loopProbe 阶段归因：失败发生时活跃的最内层阶段（正常必为 `compaction:orchestrate`；探针关闭时为 null） */
  probePhase: string | null;
  /** 失败前的耗时（ms） */
  elapsedMs: number;
}

/** 压缩执行结果（P1-2 扩展：success 时携带摘要调用信封供事件重建） */
/**
 * INV-EC-B2：采纳判据 —— 压缩"生效"必须真的变小（同估值器前后对比）。
 * 导出为纯函数便于单测直接钉住这条不变量。
 */
export function isCompactionReduction(
  beforeTokens: number,
  afterTokens: number
): boolean {
  return afterTokens < beforeTokens;
}

/** #2814：有效压缩的最小节省比例（低收益不得清零 no_effect 退避） */
export const MIN_EFFECTIVE_COMPACTION_SAVING_RATIO = 0.01;

/**
 * #2814：是否属于「有效压缩」——必须真实变小、节省率达标，且（传入预算时）
 * 压缩后不再超出预算。0%/0.1% 这类微压仍可保留 applied 事件语义，但不得清退避。
 */
export function isEffectiveCompactionReduction(
  beforeTokens: number,
  afterTokens: number,
  options: { minSavingRatio?: number; maxTokens?: number } = {}
): boolean {
  if (!(beforeTokens > 0) || !(afterTokens < beforeTokens)) return false;
  if (
    typeof options.maxTokens === 'number' &&
    afterTokens > options.maxTokens
  ) {
    return false;
  }
  const minRatio =
    options.minSavingRatio ?? MIN_EFFECTIVE_COMPACTION_SAVING_RATIO;
  return (beforeTokens - afterTokens) / beforeTokens >= minRatio;
}

/** P0-2 / B17（2026-12-15）：compaction 请求结局归因（宿主映射到 request/end.outcome） */
export const COMPACTION_REQUEST_OUTCOME = {
  success: 'success',
  error: 'error',
  aborted: 'aborted',
} as const;
export type CompactionRequestOutcome =
  (typeof COMPACTION_REQUEST_OUTCOME)[keyof typeof COMPACTION_REQUEST_OUTCOME];

/** P2-2：compaction 请求边界上报（由宿主 ChatManager 实现/注入） */
export interface CompactionRequestReporter {
  start(
    sessionId: string,
    info: { model?: string }
  ): Promise<number | undefined>;
  finish(
    sessionId: string,
    requestId: number | undefined,
    info: {
      usage?: unknown;
      durationMs?: number;
      /** P0-2 / B17：结局归因（必写；host 落 request/end） */
      outcome: CompactionRequestOutcome;
    }
  ): Promise<void>;
}

export type CompactionOutcome = {
  messages: ChatMessage[];
  applied: boolean;
  /** #2909：折叠前原始轨迹归档路径（可 file_read 回读） */
  archivePath?: string;
  summaryEnvelope?: CompactionSummaryEnvelope;
  /**
   * B3-3：失败归因（仅失败时存在）。**存在即表示"这次压缩尝试失败"**，
   * 与"未触发/无效果"（`applied:false` 但无 `failure`）区分开。
   */
  failure?: CompactionFailure;
  /**
   * M5（2026-10-06）：Tier 3 折叠后「关键实体保留度」（跨批按实体总量加权聚合）。
   * 仅 **Tier 3** 产出（Tier 1/2 按设计有损、无摘要 ⇒ 缺省）。**仅观测，不改压缩行为**。
   */
  retention?: RetentionResult;
  /**
   * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：压缩已进入**降级冷却**。
   *
   * 连续多次 trigger 却压不动（含 Tier3 超时）时，本轮**不再调用 LLM 压缩**，
   * 直接交给调用方走截断兜底。存在即表示"本次主动跳过"，与"未触发/无效果"区分。
   */
  degraded?: {
    reason: 'consecutive_no_effect' | 'low_saving' | 'lock_busy';
    /** 冷却截止时间（ms epoch）；到期后允许再试 */
    until: number;
  };
  /**
   * 2026-12-26（Phase 34）：warn 阶段 Tier1 只剩受保护小结果时为**预期无操作**
   * （不是压缩失败/压不动）；调用方据此跳过 no_effect 计数与告警提示。
   */
  noopReason?: 'protected_only';
};
