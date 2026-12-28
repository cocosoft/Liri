import { describe, expect, it } from 'bun:test';
import {
  isEvaluationApproved,
  normalizeGoalDecision,
  normalizeSwarmDecision,
  normalizeVerifierDecision,
} from '../../../shared/utils/evaluationSeam';

describe('Evaluator 统一 seam 决策映射（#1620）', () => {
  it('VerifierAgent：APPROVE/REJECT/ESCALATE → approve/reject/escalate', () => {
    expect(
      normalizeVerifierDecision({
        passed: true,
        confidence: 0.9,
        verdict: 'APPROVE',
        checks: [{ item: 'a', passed: true }],
        checkPassRate: 1,
      })
    ).toMatchObject({
      source: 'verifier_agent',
      decision: 'approve',
      passed: true,
      confidence: 0.9,
      rawVerdict: 'APPROVE',
    });
    expect(
      normalizeVerifierDecision({
        passed: false,
        confidence: 0,
        verdict: 'REJECT',
        feedback: 'bad',
      })
    ).toMatchObject({ decision: 'reject', passed: false, feedback: 'bad' });
    expect(
      normalizeVerifierDecision({
        passed: false,
        confidence: 0,
        verdict: 'ESCALATE',
      })
    ).toMatchObject({ decision: 'escalate', passed: false });
  });

  it('AlwaysOn goalEvaluator 三值映射', () => {
    expect(
      normalizeGoalDecision({ verdict: 'achieved', reason: 'ok' })
    ).toMatchObject({
      source: 'always_on_goal',
      decision: 'approve',
      passed: true,
      feedback: 'ok',
    });
    expect(
      normalizeGoalDecision({ verdict: 'not_achieved', reason: 'partial' })
    ).toMatchObject({ decision: 'reject', passed: false });
    expect(
      normalizeGoalDecision({ verdict: 'unverified', reason: 'no evidence' })
    ).toMatchObject({ decision: 'escalate', passed: false });
  });

  it('AgentSwarm verifier：pass / explicit=false 升级 / feedback 保留', () => {
    expect(
      normalizeSwarmDecision({ pass: true, explicit: true })
    ).toMatchObject({
      source: 'agent_swarm',
      decision: 'approve',
      passed: true,
    });
    expect(
      normalizeSwarmDecision({ pass: false, explicit: true, feedback: 'fix' })
    ).toMatchObject({ decision: 'reject', passed: false, feedback: 'fix' });
    expect(
      normalizeSwarmDecision({
        pass: false,
        explicit: false,
        feedback: 'parse',
      })
    ).toMatchObject({ decision: 'escalate', passed: false, feedback: 'parse' });
  });

  it('isEvaluationApproved 仅 approve 放行（fail-closed）', () => {
    expect(isEvaluationApproved({ decision: 'approve' })).toBe(true);
    for (const decision of ['reject', 'escalate', 'unknown'] as const) {
      expect(isEvaluationApproved({ decision })).toBe(false);
    }
  });
});
