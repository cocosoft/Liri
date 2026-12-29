/**
 * #1850：全部 attempt 为环境噪声（failureKind=infra）的任务，已按 G-08 从
 * pass 指标分母排除；门禁不得再把它当作 pass1=0/passK=false 判回归。
 */
import { describe, expect, it } from 'bun:test';
import {
  checkGate,
  type Baseline,
  type BaselineEntry,
} from '@modules/evals/scoring';
import type {
  EvalAttempt,
  EvalRunSummary,
  EvalTaskResult,
} from '@modules/evals/types';

function infraAttempt(index: number): EvalAttempt {
  return {
    index,
    assertion: { pass: false, reason: 'provider quota exhausted' },
    asExpected: false,
    failureKind: 'infra',
  } as unknown as EvalAttempt;
}

function answeredAttempt(index: number, asExpected: boolean): EvalAttempt {
  return {
    index,
    assertion: { pass: asExpected, reason: asExpected ? 'ok' : 'assert fail' },
    asExpected,
    failureKind: 'assert',
  } as unknown as EvalAttempt;
}

function taskResult(
  id: string,
  attempts: EvalAttempt[],
  pass1: number,
  passK: boolean
): EvalTaskResult {
  return {
    task: { id },
    attempts,
    pass1,
    passK,
    assertPassCount: attempts.filter((a) => a.assertion.pass).length,
  } as unknown as EvalTaskResult;
}

function summaryOf(tasks: EvalTaskResult[]): EvalRunSummary {
  return {
    startedAt: '2026-12-29T00:00:00.000Z',
    finishedAt: '2026-12-29T00:00:01.000Z',
    model: 'probe-model',
    k: 8,
    tasks,
    passKRate: 0,
    pass1Mean: 0,
    judgeSanityOk: true,
  };
}

const ENTRY: BaselineEntry = { requirePassK: false, minPass1: 0.75 };

describe('#1850 checkGate：全噪声任务按未观测处理', () => {
  it('全部 attempt 为 infra 的任务不触发 pass1/passK 回归', () => {
    const baseline: Baseline = {
      requireJudgeSanity: true,
      tasks: { noisy: ENTRY, healthy: ENTRY },
    };
    const failures = checkGate(
      summaryOf([
        taskResult('noisy', [1, 2, 3].map(infraAttempt), 0, false),
        taskResult(
          'healthy',
          [1, 2, 3].map((i) => answeredAttempt(i, true)),
          1,
          true
        ),
      ]),
      baseline
    );
    expect(failures).toEqual([]);
  });

  it('有已作答失败 attempt 的任务仍照常报回归', () => {
    const baseline: Baseline = {
      requireJudgeSanity: true,
      tasks: { flaky: ENTRY },
    };
    const failures = checkGate(
      summaryOf([
        taskResult(
          'flaky',
          [
            infraAttempt(1),
            answeredAttempt(2, true),
            answeredAttempt(3, false),
          ],
          0.5,
          false
        ),
      ]),
      baseline
    );
    expect(failures.some((f) => f.includes('pass^1'))).toBe(true);
  });
});
