/**
 * 聚合门禁（T9/9.3 机制，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §11
 * 职责边界：**本文件只覆盖"机制"**（`baseline.aggregate` 的判定与样本不足拦截）。
 * 具体数值（`minPass1Mean`）必须等 nightly 全量观测后再填 —— 当前基线**未登记** `aggregate`，
 * 因此对既有门禁零行为变化。
 *
 * 覆盖验收：
 *  - I1a：全量 50 题 × k=8 = 400 样本 ≥ 200 ⇒ 只按均值判定
 *  - I2a：12 题 × k=8 = 96 样本 < 200 ⇒ 判违规「样本不足」
 *  - 回归：基线未登记 `aggregate` ⇒ 不产生任何聚合判定
 */
import { describe, expect, it } from 'bun:test';
import {
  checkGate,
  type Baseline,
  type BaselineAggregate,
  type BaselineEntry,
} from '@modules/evals/scoring';
import type { EvalRunSummary, EvalTaskResult } from '@modules/evals/types';

const PASSING: BaselineEntry = { minPass1: 1, requirePassK: true };

/** 构造一条"已跑且达标"的任务结果（attempts 数量 = 样本数） */
function executedTask(id: string, attempts: number): EvalTaskResult {
  return {
    task: { id },
    pass1: 1,
    passK: true,
    assertPassCount: attempts,
    attempts: Array.from({ length: attempts }, () => ({ asExpected: true })),
  } as unknown as EvalTaskResult;
}

function summaryOf(tasks: EvalTaskResult[], pass1Mean: number): EvalRunSummary {
  return {
    startedAt: '2026-12-14T00:00:00.000Z',
    finishedAt: '2026-12-14T00:00:01.000Z',
    model: 'probe-model',
    k: 8,
    tasks,
    passKRate: 1,
    pass1Mean,
    judgeSanityOk: true,
  };
}

function baselineOf(ids: string[], aggregate?: BaselineAggregate): Baseline {
  const tasks: Record<string, BaselineEntry> = {};
  for (const id of ids) tasks[id] = PASSING;
  return {
    requireJudgeSanity: true,
    tasks,
    ...(aggregate ? { aggregate } : {}),
  };
}

describe('checkGate：聚合门禁（T9 机制）', () => {
  it('I1a：400 样本 ≥ 200 且均值达标 ⇒ 无聚合违规', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `task-${i}`);
    const failures = checkGate(
      summaryOf(
        ids.map((id) => executedTask(id, 8)),
        0.9
      ),
      baselineOf(ids, { minPass1Mean: 0.8, minAggregateSamples: 200 })
    );

    expect(failures.filter((f) => f.includes('聚合'))).toEqual([]);
  });

  it('I2a：96 样本 < 200 ⇒ 判"样本不足，结论不可信"', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `task-${i}`);
    const failures = checkGate(
      summaryOf(
        ids.map((id) => executedTask(id, 8)),
        1
      ),
      baselineOf(ids, { minPass1Mean: 0.8, minAggregateSamples: 200 })
    );

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('聚合样本不足：96 < 200');
    expect(failures[0]).toContain('结论不可信');
  });

  it('样本足够但均值低于门禁 ⇒ 报聚合 pass^1', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `task-${i}`);
    const failures = checkGate(
      summaryOf(
        ids.map((id) => executedTask(id, 8)),
        0.6
      ),
      baselineOf(ids, { minPass1Mean: 0.8, minAggregateSamples: 200 })
    );

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('聚合 pass^1 均值 60.0%');
    expect(failures[0]).toContain('门禁 80.0%');
  });

  it('回归：基线未登记 aggregate ⇒ 不产生任何聚合判定', () => {
    const ids = ['task-a'];
    const failures = checkGate(
      summaryOf([executedTask('task-a', 1)], 0),
      baselineOf(ids)
    );

    expect(failures.filter((f) => f.includes('聚合'))).toEqual([]);
  });
});
