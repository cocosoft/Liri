// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 回合进展账本（P2-2，2026-12-21）
 *
 * 记录每轮工具结果的结构化进展信号；连续无进展/同类失败达到阈值时给出收敛建议：
 * - 有效进展（读写成功/测试通过/步骤完成/错误减少）清零连续计数；
 * - 连续 2 轮同类失败 ⇒ repeated_failure（先 steer 纠偏，不立即收敛）；
 * - 连续 3 轮无新增进展 ⇒ no_progress（请求既有 forceConverge 收口）。
 */

export type ProgressSignalKind =
  | 'read_new'
  | 'write_success'
  | 'test_pass'
  | 'task_step_done'
  | 'error_reduced'
  | 'tool_failure'
  | 'no_progress';

export interface ProgressSignal {
  kind: ProgressSignalKind;
  category?: string;
  detail?: Record<string, unknown>;
}

export interface ProgressSnapshot {
  totalSignals: number;
  progressSignals: number;
  consecutiveNoProgress: number;
  consecutiveSameFailure: number;
  lastFailureCategory: string | null;
  lastSignalKind: ProgressSignalKind;
}

export interface ConvergenceDecision {
  converge: boolean;
  reason: 'no_progress' | 'repeated_failure' | 'budget' | null;
}

const PROGRESS_KINDS: ReadonlySet<ProgressSignalKind> = new Set([
  'read_new',
  'write_success',
  'test_pass',
  'task_step_done',
  'error_reduced',
]);

const NO_PROGRESS_CONVERGE_ROUNDS = 3;
const REPEATED_FAILURE_STEER_ROUNDS = 2;

export class TurnProgressTracker {
  private totalSignals = 0;
  private progressSignals = 0;
  private consecutiveNoProgress = 0;
  private consecutiveSameFailure = 0;
  private lastFailureCategory: string | null = null;
  private lastSignalKind: ProgressSignalKind = 'no_progress';

  record(signal: ProgressSignal): ProgressSnapshot {
    this.totalSignals += 1;
    this.lastSignalKind = signal.kind;
    if (PROGRESS_KINDS.has(signal.kind)) {
      this.progressSignals += 1;
      this.consecutiveNoProgress = 0;
      this.consecutiveSameFailure = 0;
      this.lastFailureCategory = null;
      return this.snapshot();
    }
    this.consecutiveNoProgress += 1;
    if (signal.kind === 'tool_failure') {
      const category = signal.category ?? 'tool_error';
      if (this.lastFailureCategory === category) {
        this.consecutiveSameFailure += 1;
      } else {
        this.lastFailureCategory = category;
        this.consecutiveSameFailure = 1;
      }
    } else {
      this.consecutiveSameFailure = 0;
      this.lastFailureCategory = null;
    }
    return this.snapshot();
  }

  snapshot(): ProgressSnapshot {
    return {
      totalSignals: this.totalSignals,
      progressSignals: this.progressSignals,
      consecutiveNoProgress: this.consecutiveNoProgress,
      consecutiveSameFailure: this.consecutiveSameFailure,
      lastFailureCategory: this.lastFailureCategory,
      lastSignalKind: this.lastSignalKind,
    };
  }

  reset(): void {
    this.totalSignals = 0;
    this.progressSignals = 0;
    this.consecutiveNoProgress = 0;
    this.consecutiveSameFailure = 0;
    this.lastFailureCategory = null;
    this.lastSignalKind = 'no_progress';
  }
}

export function shouldConverge(
  snapshot: ProgressSnapshot
): ConvergenceDecision {
  if (snapshot.consecutiveNoProgress >= NO_PROGRESS_CONVERGE_ROUNDS) {
    return { converge: true, reason: 'no_progress' };
  }
  if (snapshot.consecutiveSameFailure >= REPEATED_FAILURE_STEER_ROUNDS) {
    return { converge: false, reason: 'repeated_failure' };
  }
  return { converge: false, reason: null };
}
