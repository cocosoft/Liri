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
  const verdictDecision = VERIFIER_DECISION[result.verdict] ?? 'unknown';
  // issue #2257：passed=false 时不得归一为 approve（低置信度 APPROVE fail-closed）
  const decision: EvaluationDecision =
    result.passed === false && verdictDecision === 'approve'
      ? 'reject'
      : verdictDecision;
  return {
    source: 'verifier_agent',
    decision,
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
    // issue #2259：rawVerdict 记录原始 verdict，而非来源 source
    ...(goal.verdict !== undefined ? { rawVerdict: goal.verdict } : {}),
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

const APPROVE_WORDS = new Set([
  'approve',
  'approved',
  'pass',
  'passed',
  'ok',
  'yes',
  'achieved',
  'success',
]);
const REJECT_WORDS = new Set([
  'reject',
  'rejected',
  'fail',
  'failed',
  'no',
  'not_achieved',
  'failure',
]);
const ESCALATE_WORDS = new Set([
  'escalate',
  'escalated',
  'unknown',
  'unverified',
  'uncertain',
]);

function toDecision(token: unknown): EvaluationDecision | undefined {
  if (typeof token !== 'string') return undefined;
  const normalized = token.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (APPROVE_WORDS.has(normalized)) return 'approve';
  if (REJECT_WORDS.has(normalized)) return 'reject';
  if (ESCALATE_WORDS.has(normalized)) return 'escalate';
  return undefined;
}

export interface ParsedEvaluationVerdictFields {
  /** 是否解析出明确结论（verdict/pass/decision/achieved 任一可识别） */
  recognized: boolean;
  /** 是否来自显式布尔/结构化判定（供 fail-closed 诊断区分） */
  explicit: boolean;
  decision?: EvaluationDecision;
  passed?: boolean;
  verdict?: string;
  feedback?: string;
  confidence?: number;
  checks?: NormalizedEvaluationCheck[];
}

/**
 * 统一从已解析的 JSON 对象中提取评估结论字段（#1620）。
 * 兼容 VerifierAgent `{verdict,confidence,checks,feedback}`、AgentSwarm `{pass,feedback}`、
 * AlwaysOn `{achieved,reason}` 三种历史形状；无明确结论时 `recognized:false`。
 */
export function parseEvaluationVerdictFields(
  record: Record<string, unknown>
): ParsedEvaluationVerdictFields {
  let decision: EvaluationDecision | undefined;
  let explicit = false;
  let verdict: string | undefined;

  if (typeof record.verdict === 'string') {
    verdict = record.verdict;
    decision = toDecision(record.verdict);
    if (decision) {
      if (record.verdict.trim().toUpperCase() === 'APPROVE') decision = 'approve';
      if (record.verdict.trim().toUpperCase() === 'REJECT') decision = 'reject';
      if (record.verdict.trim().toUpperCase() === 'ESCALATE') {
        decision = 'escalate';
      }
      explicit = true;
    }
  }
  if (decision === undefined && typeof record.decision === 'string') {
    verdict = verdict ?? record.decision;
    decision = toDecision(record.decision);
    if (decision) explicit = true;
  }
  if (decision === undefined && typeof record.achieved === 'string') {
    verdict = verdict ?? record.achieved;
    decision = toDecision(record.achieved);
    if (decision) explicit = true;
  }

  let booleanPass: boolean | undefined;
  for (const key of ['passed', 'pass', 'ok', 'approved', 'success']) {
    if (typeof record[key] === 'boolean') {
      booleanPass = record[key] as boolean;
      break;
    }
  }
  if (booleanPass !== undefined) {
    explicit = true;
    if (decision === undefined) {
      decision = booleanPass ? 'approve' : 'reject';
    } else if (booleanPass === false && decision === 'approve') {
      decision = 'reject';
    } else if (booleanPass === true && decision !== 'approve') {
      decision = 'reject';
    }
    if (verdict === undefined) verdict = booleanPass ? 'passed' : 'failed';
  }

  const confidence =
    typeof record.confidence === 'number' &&
    Number.isFinite(record.confidence)
      ? Math.max(0, Math.min(1, record.confidence))
      : undefined;

  let feedback: string | undefined;
  for (const key of ['feedback', 'reason', 'message', 'detail']) {
    const v = record[key];
    if (typeof v === 'string' && v.trim() !== '') {
      feedback = v.trim();
      break;
    }
  }

  let checks: NormalizedEvaluationCheck[] | undefined;
  if (Array.isArray(record.checks)) {
    const parsed: NormalizedEvaluationCheck[] = [];
    for (const entry of record.checks) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry)
      ) {
        continue;
      }
      const rec = entry as Record<string, unknown>;
      const item =
        typeof rec.item === 'string'
          ? rec.item
          : typeof rec.name === 'string'
            ? rec.name
            : undefined;
      const passedRaw = rec.passed ?? rec.ok;
      if (typeof item !== 'string' || item.trim() === '') continue;
      if (typeof passedRaw !== 'boolean') continue;
      parsed.push({ item: item.trim(), passed: passedRaw });
    }
    if (parsed.length > 0) checks = parsed;
  }

  if (decision === undefined) {
    return { recognized: false, explicit: false };
  }
  return {
    recognized: true,
    explicit,
    decision,
    passed: decision === 'approve',
    ...(verdict !== undefined ? { verdict } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };
}
