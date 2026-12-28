/**
 * Evaluator seam（#1620，2026-12-28）：把 VerifierAgent 作为统一评估底座复用。
 *
 * 供 AlwaysOn 目标达成自评等消费方以薄适配调用既有 VerifierAgent：
 * 输入目标摘要 + 执行证据，经标准 VerifierAgent（fail-closed / checks / confidence）
 * 产出三值结论，避免再写第二套验证提示词与判定分支。
 */
import type { VerifierAgent } from './VerifierAgent.js';
import { normalizeVerifierDecision } from '@shared/utils/evaluationSeam';

export type VerifierBackedGoalVerdict =
  | 'achieved'
  | 'not_achieved'
  | 'unverified';

export interface VerifierBackedGoalEvaluation {
  verdict: VerifierBackedGoalVerdict;
  reason?: string;
  source: 'verifier_agent';
  /** 原始 VerifierAgent 判定（APPROVE/REJECT/ESCALATE），排障用 */
  rawVerdict?: string;
}

export interface VerifierBackedGoalInput {
  agent: VerifierAgent;
  goalSummary: string;
  evidence: string;
  sessionId: string;
  turnCount: number;
  signal: AbortSignal;
  maxEvidenceChars?: number;
}

export async function evaluateGoalWithVerifierAgent(
  input: VerifierBackedGoalInput
): Promise<VerifierBackedGoalEvaluation> {
  const result = await input.agent.verify(
    {
      messages: [{ role: 'user', content: input.goalSummary }],
      toolResults: [
        {
          toolName: 'execution_evidence',
          toolCallId: 'goal-evidence',
          result: input.evidence,
        },
      ],
      turnCount: input.turnCount,
      sessionId: input.sessionId,
      reviewGuidelines:
        `判断以下目标是否达成：${input.goalSummary}\n` +
        '只依据给出的执行证据判断；证据不足时给出 ESCALATE，不要臆测。',
      maxCharsPerToolResult: input.maxEvidenceChars ?? 4000,
    },
    input.signal
  );
  const normalized = normalizeVerifierDecision(result);
  const verdict: VerifierBackedGoalVerdict =
    normalized.decision === 'approve'
      ? 'achieved'
      : normalized.decision === 'reject'
        ? 'not_achieved'
        : 'unverified';
  return {
    verdict,
    ...(normalized.feedback ? { reason: normalized.feedback } : {}),
    source: 'verifier_agent',
    ...(normalized.rawVerdict ? { rawVerdict: normalized.rawVerdict } : {}),
  };
}
