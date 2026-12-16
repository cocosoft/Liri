// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 对外榜单导出回归（2026-12-16）
 *
 * 被测对象是**纯函数**：标准报告 → `liri-leaderboard-entry/v1`。
 * 断言重点：① 字段逐项映射（不新增派生指标）；② 口径名随条目透出；
 * ③ `notes` 必须带「非官方格式」声明，外部基准存在时追加「不可对等」提示；
 * ④ 写出文件可被 JSON 解析且 schema 正确。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import {
  LEADERBOARD_ENTRY_SCHEMA,
  buildLeaderboardEntry,
  writeLeaderboardEntry,
} from '@modules/evals/leaderboard';
import {
  STANDARD_REPORT_SCHEMA,
  buildStandardReport,
} from '@modules/evals/standardReport';
import type {
  EvalAttempt,
  EvalRunSummary,
  EvalTask,
  EvalTaskResult,
} from '@modules/evals/types';

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
});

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

/** 一份含「自研 + 外部基准」的最小运行汇总 */
function makeSummary(withExternal = true): EvalRunSummary {
  const internal = makeTask({ id: 'liri-smoke', name: '自研冒烟' });
  const external = makeTask({
    id: 'gaia:g1',
    name: 'GAIA g1',
    source: {
      benchmark: 'gaia',
      version: 'v1',
      split: 'validation',
      instanceId: 'g1',
      license: 'CC-BY-4.0',
      scoringStandard: 'gaia-normalized-exact-match',
    },
  });

  const results: EvalTaskResult[] = [
    makeResult(internal, [makeAttempt(), makeAttempt({ index: 2 })]),
    ...(withExternal
      ? [
          makeResult(external, [
            makeAttempt({ index: 1, assertion: { pass: true } }),
          ]),
        ]
      : []),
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
    passKRate: 1,
    pass1Mean: 1,
    judgeSanityOk: true,
  };
}

describe('对外榜单条目（liri-leaderboard-entry/v1）', () => {
  it('字段逐项映射，外部基准分组带 external 与口径名', () => {
    const report = buildStandardReport(makeSummary());
    const entry = buildLeaderboardEntry(report);

    expect(entry.schema).toBe(LEADERBOARD_ENTRY_SCHEMA);
    expect(entry.report.schema).toBe(STANDARD_REPORT_SCHEMA);
    expect(entry.report.taskSetHash).toBe('hash123');
    expect(entry.system.model).toBe('unit-model');
    expect(entry.system.judgeModel).toBe('deterministic');
    expect(entry.evaluation.k).toBe(2);
    expect(entry.dataset.taskCount).toBe(2);
    expect(entry.dataset.externalTaskCount).toBe(1);
    expect(entry.overall.pass1Mean).toBe(report.metrics.pass1Mean);
    expect(entry.overall.passKRate).toBe(report.metrics.passKRate);

    const gaia = entry.benchmarks.find((b) => b.benchmark === 'gaia');
    expect(gaia?.external).toBe(true);
    expect(gaia?.scoringStandards).toEqual(['gaia-normalized-exact-match']);
    expect(gaia?.splits).toEqual(['validation']);
    expect(gaia?.pass1Mean).toBe(1);

    const internalGroup = entry.benchmarks.find(
      (b) => b.benchmark === 'liri-internal'
    );
    expect(internalGroup?.external).toBe(false);
  });

  it('notes 必含「非官方格式」声明；有外部基准时追加「不可对等」提示', () => {
    const entry = buildLeaderboardEntry(buildStandardReport(makeSummary(true)));
    expect(entry.notes[0]).toContain('非 Inspect AI / OpenAI Evals');
    expect(entry.notes.some((n) => n.includes('不可直接对等'))).toBe(true);
  });

  it('只有自研题集时不出现「不可对等」提示（不做无关声明）', () => {
    const entry = buildLeaderboardEntry(
      buildStandardReport(makeSummary(false))
    );
    expect(entry.benchmarks.map((b) => b.benchmark)).toEqual(['liri-internal']);
    expect(entry.notes.some((n) => n.includes('不可直接对等'))).toBe(false);
  });

  it('判分器自检未通过时如实追加提示', () => {
    const summary = makeSummary(true);
    const entry = buildLeaderboardEntry(
      buildStandardReport({ ...summary, judgeSanityOk: false })
    );
    expect(entry.evaluation.judgeSanityOk).toBe(false);
    expect(entry.notes.some((n) => n.includes('自检未通过'))).toBe(true);
  });

  it('子类分组镜像到 subgroups；无子类信息时不出现该字段', () => {
    const summary = makeSummary(true);
    const external = summary.tasks[1].task.source;
    if (!external) throw new Error('fixture 缺少外部基准任务');
    summary.tasks[1].task.source = { ...external, category: 'level-1' };

    const entry = buildLeaderboardEntry(buildStandardReport(summary));
    expect(entry.subgroups?.map((g) => [g.benchmark, g.category])).toEqual([
      ['gaia', 'level-1'],
    ]);
    // benchmark 维度不带 category（只有 subgroups 带）
    expect(entry.benchmarks.every((b) => b.category === undefined)).toBe(true);

    const plain = buildLeaderboardEntry(buildStandardReport(makeSummary(true)));
    expect(plain.subgroups).toBeUndefined();
  });

  it('writeLeaderboardEntry 写出可解析 JSON，文件名由 startedAt 派生', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-leaderboard-'));
    scratchDirs.push(dir);
    const path = writeLeaderboardEntry(buildStandardReport(makeSummary()), dir);
    expect(path).toContain('leaderboard-2026-12-16T00-00-00-000Z.json');
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as {
      schema: string;
      benchmarks: unknown[];
    };
    expect(parsed.schema).toBe(LEADERBOARD_ENTRY_SCHEMA);
    expect(parsed.benchmarks.length).toBe(2);
  });
});
