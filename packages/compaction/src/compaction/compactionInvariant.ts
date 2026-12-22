// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 压缩提交不变量（P2-4，2026-12-21）
 *
 * 纯函数契约：
 * - 同一 windowBasis 下比较 before/after，applied 必须 after < before；
 * - 摘要非空且不得嵌套历史摘要标记；
 * - 必须携带任务续接状态（目标/未完成步骤/下一步），避免压缩后丢失任务进度。
 */

export type CompactionRejectReason =
  | 'no_reduction'
  | 'basis_mismatch'
  | 'empty_summary'
  | 'nested_summary'
  | 'missing_task_state';

export interface ContinuationSummary {
  goal: string;
  completed: string[];
  pending: string[];
  blockers: string[];
  nextStep: string;
}

export interface ContinuationProjection {
  goal?: string;
  completed?: readonly string[];
  pending?: readonly string[];
  blockers?: readonly string[];
  nextStep?: string;
}

export interface CompactionCommitInput {
  beforeTokens: number;
  afterTokens: number;
  beforeBasis: string;
  afterBasis: string;
  summary: string;
  summaryEmpty?: boolean;
  taskState?: ContinuationSummary;
}

export interface CompactionCommitPolicy {
  /** Tier2 无摘要折叠是合法路径；默认严格拒绝空摘要 */
  allowEmptySummary?: boolean;
  /** 任务续接投影尚未全量接线时，允许调用方显式暂缓该项校验 */
  requireTaskState?: boolean;
}

export type CompactionCommitDecision =
  | { ok: true; savingRatio: number }
  | { ok: false; reason: CompactionRejectReason };

function normalizeList(values: readonly string[] | undefined): string[] {
  return (values ?? [])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

/** 从任务/目标投影生成结构化任务续接摘要（压缩后注入） */
export function buildContinuationSummary(
  projection: ContinuationProjection
): ContinuationSummary {
  return {
    goal: (projection.goal ?? '').trim(),
    completed: normalizeList(projection.completed),
    pending: normalizeList(projection.pending),
    blockers: normalizeList(projection.blockers),
    nextStep: (projection.nextStep ?? '').trim(),
  };
}

function hasMeaningfulTaskState(taskState: ContinuationSummary): boolean {
  return (
    taskState.goal.length > 0 ||
    taskState.pending.length > 0 ||
    taskState.nextStep.length > 0
  );
}

const COMPACTION_SUMMARY_WRAPPER_MARKER = '[Previous conversation summary]';

/**
 * 允许最外层恰好一个正常包装头（CompactionOrchestrator 文本回退产物），
 * 但严禁摘录正文里再次嵌套历史摘要标记。
 */
function hasNestedSummaryMarker(summary: string): boolean {
  const marker = COMPACTION_SUMMARY_WRAPPER_MARKER.toLowerCase();
  let rest = summary.trim();
  if (rest.toLowerCase().startsWith(marker)) {
    rest = rest.slice(COMPACTION_SUMMARY_WRAPPER_MARKER.length).trimStart();
  }
  return rest.toLowerCase().includes(marker);
}

/** 校验一次压缩提交是否满足不变量（单调下降/同口径/摘要健康/任务续接） */
export function validateCompactionCommit(
  input: CompactionCommitInput,
  policy: CompactionCommitPolicy = {}
): CompactionCommitDecision {
  if (input.beforeBasis !== input.afterBasis) {
    return { ok: false, reason: 'basis_mismatch' };
  }
  if (
    !Number.isFinite(input.beforeTokens) ||
    !Number.isFinite(input.afterTokens) ||
    input.beforeTokens <= 0 ||
    input.afterTokens >= input.beforeTokens
  ) {
    return { ok: false, reason: 'no_reduction' };
  }
  const summary = (input.summary ?? '').trim();
  if (
    policy.allowEmptySummary !== true &&
    (input.summaryEmpty === true || summary.length === 0)
  ) {
    return { ok: false, reason: 'empty_summary' };
  }
  if (summary.length > 0 && hasNestedSummaryMarker(summary)) {
    return { ok: false, reason: 'nested_summary' };
  }
  if (
    policy.requireTaskState !== false &&
    (!input.taskState || !hasMeaningfulTaskState(input.taskState))
  ) {
    return { ok: false, reason: 'missing_task_state' };
  }
  return {
    ok: true,
    savingRatio: (input.beforeTokens - input.afterTokens) / input.beforeTokens,
  };
}
