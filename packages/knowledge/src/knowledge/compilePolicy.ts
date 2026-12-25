/**
 * 编译纯策略判定（从 KnowledgeCompiler 拆出，便于单测与职责收敛）。
 */
import { DIGEST_REVERIFY_INTERVAL_MS } from './defaults';

/** K9（2026-11-26）：mtime 未变时，内容摘要该怎么处理的判定结果 */
export type DigestCheckVerdict = 'size-changed' | 'reverify' | 'defer';

/**
 * K9：决定「mtime 未变」的文件是否需要读内容做摘要复检。
 * - 旧快照没有 size ⇒ reverify；
 * - size 变了 ⇒ size-changed；
 * - 大小未变且周期未到 ⇒ defer；到期 ⇒ reverify。
 */
export function decideDigestCheck(args: {
  prevSize?: number;
  currentSize: number;
  digestCheckedAt?: number;
  now: number;
  intervalMs?: number;
}): DigestCheckVerdict {
  if (args.prevSize === undefined) return 'reverify';
  if (args.prevSize !== args.currentSize) return 'size-changed';
  const interval = args.intervalMs ?? DIGEST_REVERIFY_INTERVAL_MS;
  const last = args.digestCheckedAt ?? 0;
  return args.now - last >= interval ? 'reverify' : 'defer';
}

/** lint 错误数棘轮的判定结果（纯函数输出，便于单测） */
export type LintRatchetDecision =
  | { action: 'adopted'; baseline: number }
  | { action: 'unchanged'; baseline: number }
  | { action: 'lowered'; previous: number; baseline: number }
  | { action: 'exceeded'; baseline: number };

/** 状态文件里的基线可能是脏值（NaN / 负数 / 非数字）⇒ 一律视为"无基线" */
function normalizeLintBaseline(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** C4：lint 错误数棘轮（只减不增） */
export function decideLintRatchet(
  currentErrors: number,
  baseline: number | undefined
): LintRatchetDecision {
  const current =
    Number.isFinite(currentErrors) && currentErrors > 0
      ? Math.floor(currentErrors)
      : 0;
  const base = normalizeLintBaseline(baseline);
  if (base === undefined) return { action: 'adopted', baseline: current };
  if (current > base) return { action: 'exceeded', baseline: base };
  if (current < base)
    return { action: 'lowered', previous: base, baseline: current };
  return { action: 'unchanged', baseline: base };
}

/** 计数可能是脏值（NaN / 负数 / 小数）⇒ 归零取整（与棘轮判定同口径） */
function normalizeLintCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** lint 棘轮快照（`/v1/knowledge/health` 的消费面） */
export interface LintRatchetSnapshot {
  errors: number;
  warnings: number;
  /** 编译状态里的基线；从未编译（或基线为脏值）⇒ null */
  baseline: number | null;
  /** no_baseline / unchanged / lowered / exceeded */
  status: 'no_baseline' | 'unchanged' | 'lowered' | 'exceeded';
}

/** C4：把当前 wiki lint 计数 + 基线折成面板可读快照（只读判定） */
export function buildLintRatchetSnapshot(
  errors: number,
  warnings: number,
  baseline: unknown
): LintRatchetSnapshot {
  const normalizedErrors = normalizeLintCount(errors);
  const normalizedWarnings = normalizeLintCount(warnings);
  const base = normalizeLintBaseline(baseline);
  if (base === undefined) {
    return {
      errors: normalizedErrors,
      warnings: normalizedWarnings,
      baseline: null,
      status: 'no_baseline',
    };
  }
  const decision = decideLintRatchet(normalizedErrors, base);
  return {
    errors: normalizedErrors,
    warnings: normalizedWarnings,
    baseline: base,
    status: decision.action === 'adopted' ? 'no_baseline' : decision.action,
  };
}
