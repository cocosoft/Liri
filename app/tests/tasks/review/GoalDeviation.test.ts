/**
 * GoalDeviation 目标偏差判定测试（T-②02，2026-10-03）
 *
 * 判据：turn 预算消耗速率 ratio = actual / expected，阈值复用既有 `UNIFIED_THRESHOLDS`
 * （WARNING = 0.75 / CRITICAL = 0.92，零新增常量）。纯函数，覆盖阈值与边界。
 */
import { describe, test, expect } from 'bun:test';
import {
  evaluateGoalDeviation,
  evaluateGoalReviewDeviation,
  REVIEW_DEVIATION_THRESHOLDS,
} from '../../../src/tasks/review/GoalDeviation';
import { UNIFIED_THRESHOLDS } from '@modules/tokenBudget/BudgetPolicy';

describe('evaluateGoalDeviation（纯函数：turn 预算消耗速率）', () => {
  test('阈值分层来自既有 UNIFIED_THRESHOLDS（防空跑假绿）', () => {
    expect(UNIFIED_THRESHOLDS.WARNING).toBe(0.75);
    expect(UNIFIED_THRESHOLDS.CRITICAL).toBe(0.92);
  });

  test('空样本 ⇒ 无发现', () => {
    expect(evaluateGoalDeviation([])).toEqual([]);
  });

  test('无预算（null / 0 / 负 / 非有限）⇒ 跳过，不臆造分母', () => {
    const findings = evaluateGoalDeviation([
      { stage: 'a', expected: null, actual: 999 },
      { stage: 'b', expected: 0, actual: 999 },
      { stage: 'c', expected: -5, actual: 999 },
      { stage: 'd', expected: Number.NaN, actual: 999 },
      { stage: 'e', expected: Number.POSITIVE_INFINITY, actual: 999 },
    ]);
    expect(findings).toEqual([]);
  });

  test('actual 非有限 ⇒ 跳过（数据异常不臆测）', () => {
    expect(
      evaluateGoalDeviation([{ stage: 'a', expected: 10, actual: Number.NaN }])
    ).toEqual([]);
  });

  test('ratio < WARNING ⇒ 不产出（正常范围不告警）', () => {
    expect(
      evaluateGoalDeviation([{ stage: 'a', expected: 10, actual: 7 }])
    ).toEqual([]);
  });

  test('ratio 恰达 WARNING(0.75) ⇒ warning（边界含等号）', () => {
    expect(
      evaluateGoalDeviation([{ stage: 'a', expected: 100, actual: 75 }])
    ).toEqual([
      {
        stage: 'a',
        expected: 100,
        actual: 75,
        ratio: 0.75,
        severity: 'warning',
      },
    ]);
  });

  test('ratio ∈ [WARNING, CRITICAL) ⇒ warning', () => {
    const findings = evaluateGoalDeviation([
      { stage: 'a', expected: 100, actual: 91 },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('warning');
    expect(findings[0].ratio).toBeCloseTo(0.91, 6);
  });

  test('ratio 恰达 CRITICAL(0.92) ⇒ critical（边界含等号）', () => {
    const findings = evaluateGoalDeviation([
      { stage: 'a', expected: 100, actual: 92 },
    ]);
    expect(findings[0].severity).toBe('critical');
  });

  test('ratio > 1（超预算）⇒ critical', () => {
    const findings = evaluateGoalDeviation([
      { stage: 'a', expected: 10, actual: 30 },
    ]);
    expect(findings[0]).toMatchObject({
      expected: 10,
      actual: 30,
      severity: 'critical',
    });
    expect(findings[0].ratio).toBe(3);
  });

  test('多阶段混合 ⇒ 只产出越阈值项，且保持输入顺序', () => {
    const findings = evaluateGoalDeviation([
      { stage: 'ok', expected: 100, actual: 10 },
      { stage: 'warn', expected: 100, actual: 80 },
      { stage: 'no-budget', expected: null, actual: 500 },
      { stage: 'crit', expected: 100, actual: 95 },
    ]);
    expect(findings.map((f) => f.stage)).toEqual(['warn', 'crit']);
    expect(findings.map((f) => f.severity)).toEqual(['warning', 'critical']);
  });
});

/**
 * B3（2026-12-06）：评审质量维度（失败率 = 1 - passRate）。
 * 与 turn 预算维度同文件、同纯函数约定；阈值见 `REVIEW_DEVIATION_THRESHOLDS`。
 */
describe('evaluateGoalReviewDeviation（纯函数：评审质量失败率）', () => {
  test('阈值取值（0.25 / 0.5；与预算阈值语义相反，不复用）', () => {
    expect(REVIEW_DEVIATION_THRESHOLDS.WARNING).toBe(0.25);
    expect(REVIEW_DEVIATION_THRESHOLDS.CRITICAL).toBe(0.5);
  });

  test('空样本 ⇒ 无发现', () => {
    expect(evaluateGoalReviewDeviation([])).toEqual([]);
  });

  test('passRate 非法（null / NaN / 越界）⇒ 跳过，不臆测', () => {
    expect(
      evaluateGoalReviewDeviation([
        { stage: 'a', passRate: null },
        { stage: 'b', passRate: Number.NaN },
        { stage: 'c', passRate: -0.1 },
        { stage: 'd', passRate: 1.1 },
      ])
    ).toEqual([]);
  });

  test('失败率 < WARNING(0.25) ⇒ 不产出', () => {
    expect(
      evaluateGoalReviewDeviation([{ stage: 'a', passRate: 0.8 }])
    ).toEqual([]);
  });

  test('失败率恰达 WARNING(0.25) ⇒ warning（边界含等号）', () => {
    const findings = evaluateGoalReviewDeviation([
      { stage: 'a', passRate: 0.75 },
    ]);
    expect(findings).toEqual([
      { stage: 'a', passRate: 0.75, failureRate: 0.25, severity: 'warning' },
    ]);
  });

  test('失败率恰达 CRITICAL(0.5) ⇒ critical（边界含等号）', () => {
    const findings = evaluateGoalReviewDeviation([
      { stage: 'a', passRate: 0.5 },
    ]);
    expect(findings[0].severity).toBe('critical');
  });

  test('同 stage 多样本 ⇒ 取平均通过率（不按最后一条覆盖）', () => {
    const findings = evaluateGoalReviewDeviation([
      { stage: 'a', passRate: 1 },
      { stage: 'a', passRate: 0.5 },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0].passRate).toBeCloseTo(0.75, 6);
    expect(findings[0].failureRate).toBeCloseTo(0.25, 6);
    expect(findings[0].severity).toBe('warning');
  });

  test('converged === 0（明确未收敛）⇒ 即使通过率高也判 critical', () => {
    const findings = evaluateGoalReviewDeviation([
      { stage: 'a', passRate: 0.95, converged: 0 },
    ]);
    expect(findings[0].severity).toBe('critical');
  });

  test('converged 1 / null 不额外升级（仍按失败率分层）', () => {
    const findings = evaluateGoalReviewDeviation([
      { stage: 'a', passRate: 0.95, converged: 1 },
      { stage: 'b', passRate: 0.6, converged: null },
    ]);
    expect(findings.map((f) => [f.stage, f.severity])).toEqual([
      ['b', 'warning'],
    ]);
  });
});
