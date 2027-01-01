/**
 * Phase A：canonical 对比基线（fast → slow 短路）。
 *
 * 三类基线按成本从低到高排列：
 * 1. 内存缓存/快照结果 vs 冷派生；
 * 2. 内核事件派生视图 vs 旧链 messages/events 派生视图；
 * 3. 完整冷重建 vs 增量投影（目录/搜索/统计）。
 * 任一先通过即短路，避免每次都跑最慢的参考路径；所有比较均为纯函数、只读。
 */
import {
  diffCanonicalSessionDigests,
  type CanonicalSessionDigest,
  type SessionCanonicalDiffReport,
} from './SessionCanonicalDigest';

export type CanonicalBaselineKind =
  | 'cache-vs-cold'
  | 'kernel-vs-reference'
  | 'cold-vs-incremental';

export interface CanonicalBaselineInput {
  name: string;
  kind: CanonicalBaselineKind;
  left: CanonicalSessionDigest;
  right: CanonicalSessionDigest;
}

export interface CanonicalBaselineResult {
  name: string;
  kind: CanonicalBaselineKind;
  status: 'pass' | 'fail' | 'skipped';
  report?: SessionCanonicalDiffReport;
}

export interface CanonicalBaselineSummary {
  passedBaseline?: string;
  passedKind?: CanonicalBaselineKind;
  results: CanonicalBaselineResult[];
}

/** 按输入顺序（fast → slow）比较，命中首个 equal 即短路，后续基线标记 skipped 不执行 diff。 */
export function evaluateCanonicalBaselines(
  baselines: readonly CanonicalBaselineInput[]
): CanonicalBaselineSummary {
  const results: CanonicalBaselineResult[] = [];
  let passed: CanonicalBaselineInput | undefined;
  for (const baseline of baselines) {
    if (passed) {
      results.push({
        name: baseline.name,
        kind: baseline.kind,
        status: 'skipped',
      });
      continue;
    }
    const report = diffCanonicalSessionDigests(baseline.left, baseline.right);
    if (report.equal) {
      passed = baseline;
      results.push({
        name: baseline.name,
        kind: baseline.kind,
        status: 'pass',
        report,
      });
      continue;
    }
    results.push({
      name: baseline.name,
      kind: baseline.kind,
      status: 'fail',
      report,
    });
  }
  return {
    ...(passed ? { passedBaseline: passed.name, passedKind: passed.kind } : {}),
    results,
  };
}

