/**
 * 基线任务缺失即失败（T8，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §10（原 E2）
 * 缺口（§F7）：`checkGate()` 只遍历 `summary.tasks`（本次跑了的），
 * 基线登记但**没跑**的任务会被静默当成通过 ⇒ "少跑题"反而更容易变绿。
 *
 * 覆盖验收：
 *  - H1a：删掉一条基线任务 ⇒ 返回非空且含「基线任务未执行」
 *  - H2a：该任务写进 `baseline.allowMissing` ⇒ 不报违规
 *  - H3a：全部基线任务都跑到 ⇒ 不出现「未执行」（只按阈值判定）
 *  - H4a：既有阈值判定（passK / pass1）行为不变
 */
import { describe, expect, it } from 'bun:test';
import {
  checkGate,
  type Baseline,
  type BaselineEntry,
} from '@modules/evals/scoring';
import type { EvalRunSummary, EvalTaskResult } from '@modules/evals/types';

const PASSING: BaselineEntry = { minPass1: 1, requirePassK: true };

/** 构造一条"已跑且达标"的任务结果（只填 checkGate 实际消费的字段） */
function executedTask(id: string, pass1 = 1): EvalTaskResult {
  return {
    task: { id },
    pass1,
    passK: pass1 === 1,
    assertPassCount: pass1 === 1 ? 1 : 0,
    attempts: [{ asExpected: pass1 === 1 }],
  } as unknown as EvalTaskResult;
}

/** 构造一份只含指定任务的最小 summary */
function summaryOf(tasks: EvalTaskResult[]): EvalRunSummary {
  return {
    startedAt: '2026-12-14T00:00:00.000Z',
    finishedAt: '2026-12-14T00:00:01.000Z',
    model: 'probe-model',
    k: 1,
    tasks,
    passKRate: 1,
    pass1Mean: 1,
    judgeSanityOk: true,
  };
}

function baselineOf(ids: string[], over: Partial<Baseline> = {}): Baseline {
  const tasks: Record<string, BaselineEntry> = {};
  for (const id of ids) tasks[id] = PASSING;
  return { requireJudgeSanity: true, tasks, ...over };
}

describe('checkGate：基线任务缺失即失败（T8）', () => {
  it('H1a：基线登记但本次没跑 ⇒ 报「基线任务未执行」', () => {
    const failures = checkGate(
      summaryOf([executedTask('task-a')]),
      baselineOf(['task-a', 'task-b'])
    );

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('基线任务未执行：task-b');
    expect(failures[0]).toContain('视为违规');
  });

  it('H2a：写进 allowMissing ⇒ 不报违规（豁免只在基线里）', () => {
    const failures = checkGate(
      summaryOf([executedTask('task-a')]),
      baselineOf(['task-a', 'task-b'], { allowMissing: ['task-b'] })
    );

    expect(failures).toEqual([]);
  });

  it('H3a：全部跑到且达标 ⇒ 空数组（不出现"未执行"）', () => {
    const failures = checkGate(
      summaryOf([executedTask('task-a'), executedTask('task-b')]),
      baselineOf(['task-a', 'task-b'])
    );

    expect(failures).toEqual([]);
  });

  it('H4a：既有阈值判定不变（passK / pass1 仍逐条报）', () => {
    const failures = checkGate(
      summaryOf([executedTask('task-a', 0.5), executedTask('task-b', 0.5)]),
      baselineOf(['task-a', 'task-b'])
    );

    // 两条都低于 100% ⇒ 每条各有 passK + pass1 两条违规；不应出现"未执行"
    expect(failures).toHaveLength(4);
    expect(failures.some((f) => f.includes('未执行'))).toBe(false);
    expect(failures.filter((f) => f.includes('pass^k 未达标'))).toHaveLength(2);
    expect(failures.filter((f) => f.includes('pass^1'))).toHaveLength(2);
  });
});
