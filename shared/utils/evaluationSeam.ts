/**
 * Evaluator 统一 seam（#1620，2026-12-28）
 *
 * 把现有三套评估器的判定结果统一投影为 `NormalizedEvaluation`：
 * - VerifierAgent（APPROVE / REJECT / ESCALATE，checks + checkPassRate）
 * - AlwaysOn goalEvaluator（achieved / not_achieved / unverified）
 * - AgentSwarm verifier（pass boolean + explicit）
 *
 * 不替换各评估器实现，不改变既有调用方判定；仅提供单一映射契约，供遥测/UI/编排
 * 以同一种语义读取结论（CS01 归一化，避免各消费方各自 `if verdict === ...`）。
 */

export type EvaluationDecision = 'approve' | 'reject' | 'escalate' | 'unknown';

export type EvaluatorSource =
  | 'verifier_agent'
  | 'always_on_goal'
  | 'agent_swarm';

export interface NormalizedEvaluationCheck {
  item: string;
  passed: boolean;
}

export interface NormalizedEvaluation {
  source: EvaluatorSource;
  decision: EvaluationDecision;
  passed: boolean;
  confidence?: number;
  feedback?: string;
  checks?: NormalizedEvaluationCheck[];
  checkPassRate?: number;
  /** 原始判定词（便于排障；不参与状态判定） */
  rawVerdict?: string;
}

export interface VerifierLikeResult {
  passed: boolean;
  confidence: number;
  verdict: 'APPROVE' | 'REJECT' | 'ESCALATE';
  feedback?: string;
  checks?: NormalizedEvaluationCheck[];
  checkPassRate?: number;
}

export interface GoalEvaluationLike {
  verdict: 'achieved' | 'not_achieved' | 'unverified';
  reason?: string;
  source?: string;
}

export interface SwarmVerifyLike {
  pass: boolean;
  explicit?: boolean;
  feedback?: string;
}

const VERIFIER_DECISION: Record<
  VerifierLikeResult['verdict'],
  EvaluationDecision
> = {
  APPROVE: 'approve',
  REJECT: 'reject',
  ESCALATE: 'escalate',
};

const GOAL_DECISION: Record<
  GoalEvaluationLike['verdict'],
  EvaluationDecision
> = {
  achieved: 'approve',
  not_achieved: 'reject',
  unverified: 'escalate',
};

export function normalizeVerifierDecision(
  result: VerifierLikeResult
): NormalizedEvaluation {
  return {
    source: 'verifier_agent',
    decision: VERIFIER_DECISION[result.verdict] ?? 'unknown',
    passed: result.passed,
    confidence: result.confidence,
    ...(result.feedback !== undefined ? { feedback: result.feedback } : {}),
    ...(result.checks !== undefined ? { checks: result.checks } : {}),
    ...(result.checkPassRate !== undefined
      ? { checkPassRate: result.checkPassRate }
      : {}),
    rawVerdict: result.verdict,
  };
}

export function normalizeGoalDecision(
  goal: GoalEvaluationLike
): NormalizedEvaluation {
  const decision = GOAL_DECISION[goal.verdict] ?? 'unknown';
  return {
    source: 'always_on_goal',
    decision,
    passed: decision === 'approve',
    ...(goal.reason !== undefined ? { feedback: goal.reason } : {}),
    ...(goal.source !== undefined ? { rawVerdict: goal.source } : {}),
  };
}

export function normalizeSwarmDecision(
  verify: SwarmVerifyLike
): NormalizedEvaluation {
  const decision: EvaluationDecision = verify.pass
    ? 'approve'
    : verify.explicit === false
      ? 'escalate'
      : 'reject';
  return {
    source: 'agent_swarm',
    decision,
    passed: verify.pass,
    ...(verify.feedback !== undefined ? { feedback: verify.feedback } : {}),
    rawVerdict: verify.pass ? 'passed' : 'failed',
  };
}

/** 统一“是否放行”口径：仅 approve 放行（未知/升级/驳回均不放行，fail-closed） */
export function isEvaluationApproved(
  evaluation: Pick<NormalizedEvaluation, 'decision'>
): boolean {
  return evaluation.decision === 'approve';
}
