// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 国际可比标准报告（liri-agent-eval-report/v1）回归：
 * 系统/数据集/指标/逐任务映射、置信区间、外部基准分组、CSV/JSON 写出。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { buildLeaderboardEntry } from '@modules/evals/leaderboard';
import {
  assertScore,
  summarizeRun,
  summarizeTask,
} from '@modules/evals/scoring';
import {
  STANDARD_REPORT_CSV_HEADER,
  STANDARD_REPORT_SCHEMA,
  buildStandardReport,
  buildStandardReportCsv,
  normalMeanInterval95,
  wilsonInterval,
  writeStandardReport,
} from '@modules/evals/standardReport';
import type {
  EvalAttempt,
  EvalRunSummary,
  EvalTask,
  EvalTaskResult,
} from '@modules/evals/types';

function makeTask(overrides: Partial<EvalTask> = {}): EvalTask {
  return {
    id: 'task',
    name: 'Task',
    level: 'L1',
    assertionPolarity: 'positive',
    prompt: () => '',
    assert: async () => ({ pass: true }),
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<EvalAttempt> = {}): EvalAttempt {
  return {
    index: 1,
    assertion: { pass: true },
    asExpected: true,
    durationMs: 100,
    ...overrides,
  };
}

function makeResult(
  task: EvalTask,
  attempts: EvalAttempt[],
  extra: Partial<EvalTaskResult> = {}
): EvalTaskResult {
  return {
    task,
    attempts,
    assertPassCount: attempts.filter((a) => a.assertion.pass).length,
    pass1: 1,
    passK: true,
    ...extra,
  };
}

function makeSummary(): EvalRunSummary {
  const internal = makeTask({ id: 'liri-smoke', name: '自研冒烟' });
  const bfcl1 = makeTask({
    id: 'bfcl:1',
    name: 'BFCL 1',
    source: {
      benchmark: 'bfcl-v3',
      version: 'v3',
      split: 'test',
      instanceId: '1',
      license: 'Apache-2.0',
      scoringStandard: 'ast_match',
    },
  });
  const bfcl2 = makeTask({
    id: 'bfcl:2',
    name: 'BFCL 2',
    source: {
      benchmark: 'bfcl-v3',
      version: 'v3',
      split: 'test',
      instanceId: '2',
      license: 'Apache-2.0',
      scoringStandard: 'ast_match',
    },
  });
  const gaia = makeTask({
    id: 'gaia:1',
    name: 'GAIA 1',
    source: {
      benchmark: 'gaia',
      version: 'v1',
      split: 'validation',
      instanceId: 'g1',
      license: 'CC-BY-4.0',
      scoringStandard: 'normalized_exact_match',
    },
  });

  const results: EvalTaskResult[] = [
    makeResult(internal, [makeAttempt(), makeAttempt({ index: 2 })]),
    makeResult(
      bfcl1,
      [
        makeAttempt({ index: 1, assertion: { pass: true } }),
        makeAttempt({
          index: 2,
          asExpected: false,
          assertion: { pass: false, reason: '参数不匹配' },
        }),
      ],
      { pass1: 0.5, passK: false, assertPassCount: 1 }
    ),
    makeResult(bfcl2, [makeAttempt(), makeAttempt({ index: 2 })]),
    makeResult(gaia, [makeAttempt()], {
      f2pP2P: {
        f2pTotal: 1,
        p2pTotal: 1,
        resolved: 1,
        breaking: 0,
        noOp: 0,
        attempts: 1,
      },
    }),
  ];

  return {
    startedAt: '2026-12-16T00:00:00.000Z',
    finishedAt: '2026-12-16T00:01:00.000Z',
    model: 'unit-model',
    k: 2,
    commit: 'abc1234',
    temperature: 0,
    judgeModel: 'deterministic',
    taskSetHash: 'hash123',
    tasks: results,
    passKRate: 0.75,
    pass1Mean: 0.875,
    resolvedRate: 1,
    reliabilityCurve: [
      { k: 1, value: 0.875, tasks: 4 },
      { k: 2, value: 0.75, tasks: 2 },
    ],
    environmentNoise: { attempts: 1, tasks: 1 },
    judgeSanityOk: true,
  };
}

describe('子类分组（X4，2026-12-17）', () => {
  const withCategory = (id: string, category?: string): EvalTask =>
    makeTask({
      id,
      name: id,
      source: {
        benchmark: 'bfcl-v3',
        version: 'v3',
        split: 'test',
        instanceId: id,
        license: 'Apache-2.0',
        scoringStandard: 'bfcl-text-json-match',
        ...(category ? { category } : {}),
      },
    });

  it('带 category 的任务额外产出 subgroups；指标与 benchmark 维度同源', () => {
    const results: EvalTaskResult[] = [
      makeResult(withCategory('bfcl:simple_0', 'simple'), [makeAttempt()]),
      makeResult(withCategory('bfcl:simple_1', 'simple'), [makeAttempt()]),
      makeResult(
        withCategory('bfcl:parallel_0', 'parallel'),
        [makeAttempt({ assertion: { pass: false }, asExpected: false })],
        { pass1: 0, passK: false, assertPassCount: 0 }
      ),
      makeResult(withCategory('bfcl:nocat_0'), [makeAttempt()]),
    ];
    const report = buildStandardReport({ ...makeSummary(), tasks: results });

    const subgroups = report.dataset.subgroups ?? [];
    expect(
      subgroups.map((g) => [g.benchmark, g.category, g.taskCount])
    ).toEqual([
      ['bfcl-v3', 'parallel', 1],
      ['bfcl-v3', 'simple', 2],
    ]);
    const simple = subgroups.find((g) => g.category === 'simple');
    const parallel = subgroups.find((g) => g.category === 'parallel');
    expect(simple?.pass1Mean).toBe(1);
    expect(parallel?.pass1Mean).toBe(0);
    expect(simple?.scoringStandards).toEqual(['bfcl-text-json-match']);

    // benchmark 维度仍是全量 4 条，且不带 category（子类只出现在 subgroups）
    const group = report.dataset.benchmarks.find(
      (g) => g.benchmark === 'bfcl-v3'
    );
    expect(group?.taskCount).toBe(4);
    expect(group?.category).toBeUndefined();
  });

  it('无任何 category ⇒ 不出现 subgroups 字段（旧报告逐字不变）', () => {
    const results: EvalTaskResult[] = [
      makeResult(withCategory('bfcl:0'), [makeAttempt()]),
    ];
    const report = buildStandardReport({ ...makeSummary(), tasks: results });
    expect(report.dataset.subgroups).toBeUndefined();
    expect('subgroups' in report.dataset).toBe(false);
  });
});

describe('标准报告置信区间', () => {
  it('Wilson 边界：n=0 返回 undefined；全成功上界为 1、下界 < 1', () => {
    expect(wilsonInterval(0, 0)).toBeUndefined();
    const ci = wilsonInterval(5, 5);
    expect(ci?.upper).toBe(1);
    expect(ci?.lower).toBeGreaterThan(0);
    expect(ci?.lower).toBeLessThan(1);
  });

  it('正态均值区间：n<2 返回 undefined；正常计算落在 [0,1]', () => {
    expect(normalMeanInterval95([1])).toBeUndefined();
    const ci = normalMeanInterval95([0.5, 1, 1]);
    expect(ci).toBeDefined();
    expect(ci!.lower).toBeLessThanOrEqual(ci!.upper);
    expect(ci!.lower).toBeGreaterThanOrEqual(0);
    expect(ci!.upper).toBeLessThanOrEqual(1);
  });
});

describe('buildStandardReport：跨平台横向对比字段', () => {
  it('系统/数据集/指标/外部基准分组齐全且可追溯', () => {
    const report = buildStandardReport(makeSummary());
    expect(report.schema).toBe(STANDARD_REPORT_SCHEMA);
    expect(report.system).toEqual({
      name: 'liri',
      harness: 'liri-evals',
      model: 'unit-model',
      commit: 'abc1234',
      temperature: 0,
      judgeModel: 'deterministic',
    });
    expect(report.dataset).toMatchObject({
      taskSetHash: 'hash123',
      taskCount: 4,
      externalTaskCount: 3,
    });
    expect(report.dataset.benchmarks.map((b) => b.benchmark)).toEqual([
      'bfcl-v3',
      'gaia',
      'liri-internal',
    ]);
    const bfcl = report.dataset.benchmarks.find(
      (b) => b.benchmark === 'bfcl-v3'
    )!;
    expect(bfcl).toMatchObject({
      versions: ['v3'],
      splits: ['test'],
      licenses: ['Apache-2.0'],
      scoringStandards: ['ast_match'],
      taskCount: 2,
      answeredTaskCount: 2,
      pass1Mean: 0.75,
      passKRate: 0.5,
    });
    expect(bfcl.confidence.passKRate?.method).toBe('wilson');
    expect(report.metrics).toMatchObject({
      pass1Mean: 0.875,
      passKRate: 0.75,
      resolvedRate: 1,
      reliabilityCurve: [
        { k: 1, value: 0.875, tasks: 4 },
        { k: 2, value: 0.75, tasks: 2 },
      ],
      confidence: {
        pass1Mean: { method: 'normal-approx' },
        passKRate: { method: 'wilson' },
      },
    });
    expect(report.tasks[1].source?.benchmark).toBe('bfcl-v3');
  });

  it('逐任务尝试剥离长正文与过程明细（报告可公开分享）', () => {
    const summary = makeSummary();
    summary.tasks[0].attempts[0] = {
      ...summary.tasks[0].attempts[0],
      finalText: 'x'.repeat(10000),
      toolCallsDetail: [{ name: 'file_read', args: { path: '/secret' } }],
      behavior: {
        selfVerificationCount: 1,
        explorationCount: 2,
        draftingRatio: 3,
        stalledRepeatCount: 0,
      },
    };
    const report = buildStandardReport(summary);
    const attempt = report.tasks[0].attempts[0];
    expect(attempt).toMatchObject({
      index: 1,
      asExpected: true,
      durationMs: 100,
      assertion: { pass: true },
    });
    expect('finalText' in attempt).toBe(false);
    expect('toolCallsDetail' in attempt).toBe(false);
    expect('behavior' in attempt).toBe(false);
    expect(JSON.stringify(report).includes('x'.repeat(100))).toBe(false);
  });
});

describe('CSV / 文件写出', () => {
  it('CSV 每 benchmark 一行 + 固定表头；写盘 JSON/CSV 可读回', () => {
    const summary = makeSummary();
    const report = buildStandardReport(summary);
    const csv = buildStandardReportCsv(report);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe(STANDARD_REPORT_CSV_HEADER.join(','));
    expect(lines).toHaveLength(1 + 3);
    expect(csv).toContain(STANDARD_REPORT_SCHEMA);
    expect(csv).toContain('bfcl-v3');

    const dir = mkdtempSync(join(tmpdir(), 'eval-standard-report-'));
    try {
      const paths = writeStandardReport(summary, dir);
      const json = JSON.parse(readFileSync(paths.jsonPath, 'utf-8')) as {
        schema: string;
      };
      expect(json.schema).toBe(STANDARD_REPORT_SCHEMA);
      expect(readFileSync(paths.csvPath, 'utf-8')).toBe(csv);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** X1：一个给分任务（GAIA quasi-exact 的 1 / 0.5）+ 一个不给分任务（旧题集口径） */
function makeScoredRun(): EvalRunSummary {
  const gaiaTask = makeTask({
    id: 'gaia:g1',
    name: 'GAIA g1',
    source: {
      benchmark: 'gaia',
      version: 'v1',
      split: 'validation',
      instanceId: 'g1',
      license: 'CC-BY-4.0',
      scoringStandard: 'gaia-quasi-exact-judged',
    },
  });
  const bfclTask = makeTask({
    id: 'bfcl:1',
    name: 'BFCL 1',
    source: {
      benchmark: 'bfcl-v3',
      version: 'v3',
      split: 'test',
      instanceId: '1',
      license: 'Apache-2.0',
      scoringStandard: 'ast_match',
    },
  });
  const gaia = summarizeTask(gaiaTask, [
    {
      index: 1,
      assertion: { pass: true, score: 1 },
      asExpected: true,
      durationMs: 1,
    },
    {
      index: 2,
      assertion: { pass: false, score: 0.5, reason: '部分分' },
      asExpected: false,
      durationMs: 1,
    },
  ]);
  const bfcl = summarizeTask(bfclTask, [makeAttempt()]);
  return summarizeRun({
    startedAt: '2026-12-17T00:00:00.000Z',
    finishedAt: '2026-12-17T00:01:00.000Z',
    model: 'unit-model',
    k: 2,
    tasks: [gaia, bfcl],
  });
}

describe('部分分（X1，2026-12-17）', () => {
  it('assertScore：显式分数优先（夹到 [0,1]）；未给分由 pass 推导 ⇒ 旧题集数值不变', () => {
    expect(assertScore({ pass: true })).toBe(1);
    expect(assertScore({ pass: false })).toBe(0);
    expect(assertScore({ pass: false, score: 0.5 })).toBe(0.5);
    expect(assertScore({ pass: true, score: 1.4 })).toBe(1);
    expect(assertScore({ pass: false, score: -0.2 })).toBe(0);
    expect(assertScore({ pass: true, score: Number.NaN })).toBe(1);
  });

  it('summarizeTask：全部已作答 attempt 显式给分才出 scoreMean；混合口径如实留白', () => {
    const task = makeTask({ id: 'gaia:g1', name: 'GAIA g1' });

    const scored = summarizeTask(task, [
      {
        index: 1,
        assertion: { pass: true, score: 1 },
        asExpected: true,
        durationMs: 1,
      },
      {
        index: 2,
        assertion: { pass: false, score: 0.5, reason: '部分分' },
        asExpected: false,
        durationMs: 1,
      },
    ]);
    // 部分分**不抬高** pass1（pass 只表示完全正确），只体现在 scoreMean
    expect(scored.scoreMean).toBe(0.75);
    expect(scored.pass1).toBe(0.5);

    const mixed = summarizeTask(task, [
      {
        index: 1,
        assertion: { pass: true, score: 1 },
        asExpected: true,
        durationMs: 1,
      },
      makeAttempt({ index: 2 }),
    ]);
    expect('scoreMean' in mixed).toBe(false);
    expect(mixed.scoreMean).toBeUndefined();

    const unscored = summarizeTask(task, [makeAttempt()]);
    expect(unscored.scoreMean).toBeUndefined();
  });

  it('summarizeRun：只对给出 scoreMean 的任务取平均（未给分任务不进分母）', () => {
    const run = makeScoredRun();
    expect(run.tasks[0].scoreMean).toBe(0.75);
    expect(run.tasks[1].scoreMean).toBeUndefined();
    expect(run.scoreMean).toBe(0.75);

    // 全部任务都不给分 ⇒ 字段不出，旧输出逐字不变
    const plain = summarizeRun({
      startedAt: '2026-12-17T00:00:00.000Z',
      finishedAt: '2026-12-17T00:01:00.000Z',
      model: 'unit-model',
      k: 1,
      tasks: [summarizeTask(makeTask({ id: 'x', name: 'X' }), [makeAttempt()])],
    });
    expect('scoreMean' in plain).toBe(false);
  });

  it('标准报告：attempt / 任务 / 分组 / metrics / CSV 均透出部分分', () => {
    const run = makeScoredRun();
    const report = buildStandardReport(run);

    expect(report.tasks[0].scoreMean).toBe(0.75);
    expect(report.tasks[0].attempts[1].assertion.score).toBe(0.5);
    // 未给分的 attempt 不出现 score 字段（不给旧题集凭空加"1 分"）
    expect('score' in report.tasks[1].attempts[0].assertion).toBe(false);
    expect(report.tasks[1].scoreMean).toBeUndefined();
    expect(report.metrics.scoreMean).toBe(0.75);

    const gaia = report.dataset.benchmarks.find((b) => b.benchmark === 'gaia');
    expect(gaia?.scoreMean).toBe(0.75);
    const bfcl = report.dataset.benchmarks.find(
      (b) => b.benchmark === 'bfcl-v3'
    );
    expect('scoreMean' in (bfcl ?? {})).toBe(false);

    const csv = buildStandardReportCsv(report).trim().split('\n');
    const index = STANDARD_REPORT_CSV_HEADER.indexOf('scoreMean');
    expect(index).toBeGreaterThan(-1);
    expect(csv[0].split(',')[index]).toBe('scoreMean');
    const gaiaRow = csv.find((line) => line.includes('gaia,'))!.split(',');
    expect(Number(gaiaRow[index])).toBe(0.75);
    const bfclRow = csv.find((line) => line.includes('bfcl-v3,'))!.split(',');
    expect(bfclRow[index]).toBe('');
  });

  it('榜单条目：overall 与分基准条目镜像 scoreMean', () => {
    const entry = buildLeaderboardEntry(buildStandardReport(makeScoredRun()));
    expect(entry.overall.scoreMean).toBe(0.75);
    const gaia = entry.benchmarks.find((b) => b.benchmark === 'gaia');
    expect(gaia?.scoreMean).toBe(0.75);
    const bfcl = entry.benchmarks.find((b) => b.benchmark === 'bfcl-v3');
    expect(bfcl?.scoreMean).toBeUndefined();

    // 无任何部分分 ⇒ 不出现该字段（旧报告逐字不变）
    const plain = buildLeaderboardEntry(buildStandardReport(makeSummary()));
    expect('scoreMean' in plain.overall).toBe(false);
  });
});
