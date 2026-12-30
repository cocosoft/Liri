/**
 * evaluation seam rawVerdict 与 passed 一致性回归
 * （issue #2259 / #2257）。
 */
import { describe, expect, it } from 'bun:test';
import {
  isEvaluationApproved,
  normalizeGoalDecision,
  normalizeVerifierDecision,
} from '../../../shared/utils/evaluationSeam';

describe('normalizeGoalDecision rawVerdict（issue #2259）', () => {
  it('rawVerdict 保留原始 verdict 而非 source', () => {
    const withSource = normalizeGoalDecision({
      verdict: 'achieved',
      source: 'model',
    });
    expect(withSource.rawVerdict).toBe('achieved');
    expect(withSource.decision).toBe('approve');
    expect(withSource.passed).toBe(true);
    expect(normalizeGoalDecision({ verdict: 'not_achieved' }).rawVerdict).toBe(
      'not_achieved'
    );
    expect(normalizeGoalDecision({ verdict: 'unverified' }).rawVerdict).toBe(
      'unverified'
    );
  });
});

describe('normalizeVerifierDecision passed 一致性（issue #2257）', () => {
  it('低置信度 APPROVE（passed=false）不被归一为 approve', () => {
    const low = normalizeVerifierDecision({
      verdict: 'APPROVE',
      passed: false,
      confidence: 0.2,
      feedback: '证据不足',
    });
    expect(low.decision).not.toBe('approve');
    expect(low.passed).toBe(false);
    expect(isEvaluationApproved(low)).toBe(false);

    const high = normalizeVerifierDecision({
      verdict: 'APPROVE',
      passed: true,
      confidence: 0.9,
    });
    expect(high.decision).toBe('approve');
    expect(isEvaluationApproved(high)).toBe(true);
  });
});
