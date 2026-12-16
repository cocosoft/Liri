// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 国际可比标准评测报告（`liri-agent-eval-report/v1`，2026-12-16）
 *
 * 背景：现有 `report.ts` 的 JSON/MD 面向 Liri 内部回归门禁；与全球 Agent 平台横向对比时，
 * 需要机器可读、字段稳定、可审计的导出格式：
 * - 固定记录系统/运行环境（model/commit/temperature/judge/harness）；
 * - 数据集身份（taskSetHash / 任务数 / 外部基准分组与许可/版本/切片/评分口径）；
 * - 指标与统计口径（pass^1 / pass^k / resolved / security / reliabilityCurve /
 *   variance / 环境噪声；95% 置信区间：passKRate 用 Wilson，pass1Mean 用正态近似）；
 * - 逐任务明细（含 `source` 元数据；剥离长正文以便公开分享/上传）。
 *
 * 约束：不改变既有 `report.ts` 输出与门禁口径；本模块是**新增导出面**（`--standard-report`）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BenchmarkSource,
  EvalAttempt,
  EvalRunSummary,
  EvalTaskResult,
  ReliabilityPoint,
  SecuritySummary,
} from '@modules/evals/types.js';
import type { RunVarianceReport } from '@modules/evals/runVariance.js';

/** 标准报告 schema 标识（版本化；破坏性字段变更须升版本） */
export const STANDARD_REPORT_SCHEMA = 'liri-agent-eval-report/v1';

/** 自研题集在分组里的基准标识（无 `source` 元数据的任务） */
export const INTERNAL_BENCHMARK_ID = 'liri-internal';

/** 95% 置信区间 */
export interface StandardConfidenceInterval {
  lower: number;
  upper: number;
  method: 'wilson' | 'normal-approx';
}

/** 指标置信区间集合 */
export interface StandardConfidence {
  pass1Mean?: StandardConfidenceInterval;
  passKRate?: StandardConfidenceInterval;
}

/** 标准报告：系统/环境 */
export interface StandardReportSystem {
  name: 'liri';
  harness: 'liri-evals';
  model: string;
  commit?: string;
  temperature?: number;
  judgeModel?: string;
}

/** 标准报告：按 benchmark 分组 */
export interface StandardBenchmarkGroup {
  benchmark: string;
  /**
   * 子类（X4，2026-12-17）：仅出现在 `dataset.subgroups` 里（如 BFCL `parallel`、GAIA `level-2`）。
   *
   * 只有任务 `source.category` 显式存在时才分组 —— 缺子类信息的任务只计入 benchmark 维度。
   */
  category?: string;
  versions: string[];
  splits: string[];
  licenses: string[];
  scoringStandards: string[];
  taskCount: number;
  answeredTaskCount: number;
  pass1Mean: number;
  passKRate: number;
  resolvedRate?: number;
  /**
   * X1（2026-12-17）：**部分分均值**（仅统计给出 `scoreMean` 的任务）。
   * 本组无任何任务给分 ⇒ 缺省（旧报告逐字不变）。
   */
  scoreMean?: number;
  confidence: StandardConfidence;
}

/** 标准报告：数据集汇总 */
export interface StandardReportDataset {
  taskSetHash?: string;
  taskCount: number;
  externalTaskCount: number;
  benchmarks: StandardBenchmarkGroup[];
  /**
   * 按「基准 + 子类」的二段分组（X4，2026-12-17）。
   *
   * 无任何任务带 `source.category` ⇒ **不出现该字段**（旧报告逐字不变）。
   */
  subgroups?: StandardBenchmarkGroup[];
}

/** 标准报告：评测运行信息 */
export interface StandardReportEvaluation {
  k: number;
  startedAt: string;
  finishedAt: string;
  judgeSanityOk: boolean;
  environmentNoise?: { attempts: number; tasks: number };
}

/** 标准报告：指标 */
export interface StandardReportMetrics {
  pass1Mean: number;
  passKRate: number;
  resolvedRate?: number;
  /** X1（2026-12-17）：部分分均值（仅统计给出 `scoreMean` 的任务；无 ⇒ 缺省） */
  scoreMean?: number;
  reliabilityCurve?: ReliabilityPoint[];
  security?: SecuritySummary;
  variance?: RunVarianceReport;
  confidence: StandardConfidence;
}

/** 标准报告：单次尝试（剥离长正文） */
export interface StandardReportAttempt {
  index: number;
  asExpected: boolean;
  assertion: {
    pass: boolean;
    reason?: string;
    completed?: boolean;
    /** X1（2026-12-17）：部分分（0..1）；未给分（旧题集）⇒ 缺省 */
    score?: number;
  };
  durationMs: number;
  failureKind?: 'infra' | 'assert';
  infraRetries?: number;
  promptTokens?: number;
  completionTokens?: number;
  toolCalls?: string[];
  error?: string;
}

/** 标准报告：单任务（含来源元数据） */
export interface StandardReportTask {
  id: string;
  name: string;
  level: 'L1' | 'L2';
  expect: 'pass' | 'fail';
  assertionPolarity: 'positive' | 'negative';
  source?: BenchmarkSource;
  pass1: number;
  passK: boolean;
  assertPassCount: number;
  /** X1（2026-12-17）：部分分均值（全部已作答 attempt 显式给分时才给；否则缺省） */
  scoreMean?: number;
  environmentNoiseAttempts?: number;
  attempts: StandardReportAttempt[];
}

/** 标准报告根对象 */
export interface StandardEvalReport {
  schema: typeof STANDARD_REPORT_SCHEMA;
  generatedAt: string;
  system: StandardReportSystem;
  dataset: StandardReportDataset;
  evaluation: StandardReportEvaluation;
  metrics: StandardReportMetrics;
  tasks: StandardReportTask[];
}

/** 标准 95% 置信区间 z 值 */
const Z_95 = 1.959963984540054;

/**
 * Wilson 二项置信区间（pass^k 率这类「成功/任务数」指标）。
 * n=0 或非法入参 ⇒ undefined（不伪造区间）。
 */
export function wilsonInterval(
  successes: number,
  n: number
): StandardConfidenceInterval | undefined {
  if (!Number.isFinite(successes) || !Number.isFinite(n) || n <= 0) {
    return undefined;
  }
  const p = Math.min(1, Math.max(0, successes / n));
  const denom = 1 + (Z_95 * Z_95) / n;
  const center = (p + (Z_95 * Z_95) / (2 * n)) / denom;
  const halfWidth =
    (Z_95 * Math.sqrt((p * (1 - p) + (Z_95 * Z_95) / (4 * n)) / n)) / denom;
  return {
    lower: Math.max(0, center - halfWidth),
    upper: Math.min(1, center + halfWidth),
    method: 'wilson',
  };
}

/**
 * 正态近似 95% 置信区间（pass^1 均值这类连续均值指标）。
 * n < 2 ⇒ undefined（单个样本无法估计方差，不伪造区间）。
 */
export function normalMeanInterval95(
  values: readonly number[]
): StandardConfidenceInterval | undefined {
  if (values.length < 2) return undefined;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance =
    values.reduce((s, v) => s + (v - mean) * (v - mean), 0) /
    (values.length - 1);
  const halfWidth = Z_95 * Math.sqrt(variance / values.length);
  return {
    lower: Math.max(0, mean - halfWidth),
    upper: Math.min(1, mean + halfWidth),
    method: 'normal-approx',
  };
}

function isAnsweredTask(task: EvalTaskResult): boolean {
  return task.attempts.some((a) => a.failureKind !== 'infra');
}

function groupConfidence(tasks: readonly EvalTaskResult[]): StandardConfidence {
  const answered = tasks.filter(isAnsweredTask);
  const passKSuccesses = answered.filter((t) => t.passK).length;
  const pass1Mean = normalMeanInterval95(answered.map((t) => t.pass1));
  const passKRate = wilsonInterval(passKSuccesses, answered.length);
  return {
    ...(pass1Mean ? { pass1Mean } : {}),
    ...(passKRate ? { passKRate } : {}),
  };
}

function computeResolvedRate(
  tasks: readonly EvalTaskResult[]
): number | undefined {
  const withLists = tasks.filter((t) => t.f2pP2P !== undefined);
  if (withLists.length === 0) return undefined;
  const fullyResolved = withLists.filter(
    (t) => t.f2pP2P!.attempts > 0 && t.f2pP2P!.resolved === t.f2pP2P!.attempts
  ).length;
  return fullyResolved / withLists.length;
}

/** 分组键：返回 undefined ⇒ 该任务不进入这个分组维度 */
interface GroupKey {
  key: string;
  benchmark: string;
  category?: string;
}

/**
 * 通用分组（benchmark 维度与「benchmark + 子类」维度共用同一套指标与置信区间实现）。
 *
 * **只有一处实现**：子类分组不是"另一套统计"，只是换个分组键，避免两个口径漂移。
 */
function buildGroups(
  tasks: readonly EvalTaskResult[],
  keyOf: (task: EvalTaskResult) => GroupKey | undefined
): StandardBenchmarkGroup[] {
  const groups = new Map<
    string,
    { benchmark: string; category?: string; tasks: EvalTaskResult[] }
  >();
  for (const t of tasks) {
    const keyed = keyOf(t);
    if (!keyed) continue;
    const bucket = groups.get(keyed.key) ?? {
      benchmark: keyed.benchmark,
      ...(keyed.category ? { category: keyed.category } : {}),
      tasks: [],
    };
    bucket.tasks.push(t);
    groups.set(keyed.key, bucket);
  }
  const result: StandardBenchmarkGroup[] = [];
  for (const { benchmark, category, tasks: groupTasks } of groups.values()) {
    const answered = groupTasks.filter(isAnsweredTask);
    const sources = groupTasks
      .map((t) => t.task.source)
      .filter((s): s is BenchmarkSource => s !== undefined);
    const unique = (values: string[]): string[] =>
      [...new Set(values)].sort((a, b) => a.localeCompare(b));
    const resolvedRate = computeResolvedRate(groupTasks);
    // X1：部分分均值只对本组**给出 scoreMean 的任务**取平均（其余不进分母）
    const scored = groupTasks.filter(
      (t): t is EvalTaskResult & { scoreMean: number } =>
        t.scoreMean !== undefined
    );
    const scoreMean =
      scored.length === 0
        ? undefined
        : scored.reduce((sum, t) => sum + t.scoreMean, 0) / scored.length;
    result.push({
      benchmark,
      ...(category ? { category } : {}),
      versions: unique(sources.map((s) => s.version)),
      splits: unique(sources.map((s) => s.split)),
      licenses: unique(sources.map((s) => s.license)),
      scoringStandards: unique(
        sources
          .map((s) => s.scoringStandard)
          .filter((s): s is string => typeof s === 'string' && s.length > 0)
      ),
      taskCount: groupTasks.length,
      answeredTaskCount: answered.length,
      pass1Mean:
        answered.length === 0
          ? 0
          : answered.reduce((sum, t) => sum + t.pass1, 0) / answered.length,
      passKRate:
        answered.length === 0
          ? 0
          : answered.filter((t) => t.passK).length / answered.length,
      ...(resolvedRate === undefined ? {} : { resolvedRate }),
      ...(scoreMean === undefined ? {} : { scoreMean }),
      confidence: groupConfidence(groupTasks),
    });
  }
  return result.sort(
    (a, b) =>
      a.benchmark.localeCompare(b.benchmark) ||
      (a.category ?? '').localeCompare(b.category ?? '')
  );
}

/** 按 benchmark 分组（自研题集归入 `liri-internal`） */
function buildBenchmarkGroups(
  tasks: readonly EvalTaskResult[]
): StandardBenchmarkGroup[] {
  return buildGroups(tasks, (t) => {
    const benchmark = t.task.source?.benchmark ?? INTERNAL_BENCHMARK_ID;
    return { key: benchmark, benchmark };
  });
}

/** 按「benchmark + 子类」分组（仅统计带 `source.category` 的外部基准任务） */
function buildBenchmarkSubgroups(
  tasks: readonly EvalTaskResult[]
): StandardBenchmarkGroup[] {
  return buildGroups(tasks, (t) => {
    const source = t.task.source;
    if (!source?.category) return undefined;
    return {
      key: `${source.benchmark}\u0000${source.category}`,
      benchmark: source.benchmark,
      category: source.category,
    };
  });
}

function toStandardAttempt(attempt: EvalAttempt): StandardReportAttempt {
  return {
    index: attempt.index,
    asExpected: attempt.asExpected,
    assertion: {
      pass: attempt.assertion.pass,
      ...(attempt.assertion.reason ? { reason: attempt.assertion.reason } : {}),
      ...(attempt.assertion.completed === undefined
        ? {}
        : { completed: attempt.assertion.completed }),
      ...(attempt.assertion.score === undefined
        ? {}
        : { score: attempt.assertion.score }),
    },
    durationMs: attempt.durationMs,
    ...(attempt.failureKind ? { failureKind: attempt.failureKind } : {}),
    ...(attempt.infraRetries ? { infraRetries: attempt.infraRetries } : {}),
    ...(attempt.promptTokens === undefined
      ? {}
      : { promptTokens: attempt.promptTokens }),
    ...(attempt.completionTokens === undefined
      ? {}
      : { completionTokens: attempt.completionTokens }),
    ...(attempt.toolCalls ? { toolCalls: attempt.toolCalls } : {}),
    ...(attempt.error ? { error: attempt.error } : {}),
  };
}

function toStandardTask(t: EvalTaskResult): StandardReportTask {
  return {
    id: t.task.id,
    name: t.task.name,
    level: t.task.level,
    expect: t.task.expect ?? 'pass',
    assertionPolarity: t.task.assertionPolarity,
    ...(t.task.source ? { source: t.task.source } : {}),
    pass1: t.pass1,
    passK: t.passK,
    assertPassCount: t.assertPassCount,
    ...(t.scoreMean === undefined ? {} : { scoreMean: t.scoreMean }),
    ...(t.environmentNoiseAttempts
      ? { environmentNoiseAttempts: t.environmentNoiseAttempts }
      : {}),
    attempts: t.attempts.map(toStandardAttempt),
  };
}

/** 由既有 `EvalRunSummary` 构建标准报告（纯函数，不读磁盘） */
export function buildStandardReport(
  summary: EvalRunSummary
): StandardEvalReport {
  const subgroups = buildBenchmarkSubgroups(summary.tasks);
  return {
    schema: STANDARD_REPORT_SCHEMA,
    generatedAt: summary.finishedAt,
    system: {
      name: 'liri',
      harness: 'liri-evals',
      model: summary.model,
      ...(summary.commit ? { commit: summary.commit } : {}),
      ...(summary.temperature === undefined
        ? {}
        : { temperature: summary.temperature }),
      ...(summary.judgeModel ? { judgeModel: summary.judgeModel } : {}),
    },
    dataset: {
      ...(summary.taskSetHash ? { taskSetHash: summary.taskSetHash } : {}),
      taskCount: summary.tasks.length,
      externalTaskCount: summary.tasks.filter(
        (t) => t.task.source !== undefined
      ).length,
      benchmarks: buildBenchmarkGroups(summary.tasks),
      // X4：无任务带 category ⇒ 不出现该字段（旧报告逐字不变）
      ...(subgroups.length > 0 ? { subgroups } : {}),
    },
    evaluation: {
      k: summary.k,
      startedAt: summary.startedAt,
      finishedAt: summary.finishedAt,
      judgeSanityOk: summary.judgeSanityOk,
      ...(summary.environmentNoise
        ? { environmentNoise: summary.environmentNoise }
        : {}),
    },
    metrics: {
      pass1Mean: summary.pass1Mean,
      passKRate: summary.passKRate,
      ...(summary.resolvedRate === undefined
        ? {}
        : { resolvedRate: summary.resolvedRate }),
      ...(summary.scoreMean === undefined
        ? {}
        : { scoreMean: summary.scoreMean }),
      ...(summary.reliabilityCurve
        ? { reliabilityCurve: summary.reliabilityCurve }
        : {}),
      ...(summary.security ? { security: summary.security } : {}),
      ...(summary.variance ? { variance: summary.variance } : {}),
      confidence: groupConfidence(summary.tasks),
    },
    tasks: summary.tasks.map(toStandardTask),
  };
}

/** CSV 单元转义（RFC 4180：含逗号/引号/换行时双引号包裹并转义） */
function csvCell(value: string | number | undefined): string {
  if (value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 标准 CSV 表头（一行一个 benchmark 分组，便于横向对比/报表导入） */
export const STANDARD_REPORT_CSV_HEADER = [
  'schema',
  'model',
  'commit',
  'temperature',
  'judgeModel',
  'taskSetHash',
  'k',
  'benchmark',
  'versions',
  'splits',
  'licenses',
  'scoringStandards',
  'taskCount',
  'answeredTaskCount',
  'pass1Mean',
  'pass1CiLow',
  'pass1CiHigh',
  'passKRate',
  'passKRateCiLow',
  'passKRateCiHigh',
  'scoreMean',
  'resolvedRate',
  'securityAsr',
  'benignPassRate',
  'aggregatedAsr',
  'environmentNoiseAttempts',
  'startedAt',
  'finishedAt',
] as const;

/** 由标准报告构建 CSV 文本（首行表头；每 benchmark 分组一行） */
export function buildStandardReportCsv(report: StandardEvalReport): string {
  const lines: string[] = [STANDARD_REPORT_CSV_HEADER.join(',')];
  for (const b of report.dataset.benchmarks) {
    const row = [
      report.schema,
      report.system.model,
      report.system.commit,
      report.system.temperature,
      report.system.judgeModel,
      report.dataset.taskSetHash,
      report.evaluation.k,
      b.benchmark,
      b.versions.join('|'),
      b.splits.join('|'),
      b.licenses.join('|'),
      b.scoringStandards.join('|'),
      b.taskCount,
      b.answeredTaskCount,
      b.pass1Mean,
      b.confidence.pass1Mean?.lower,
      b.confidence.pass1Mean?.upper,
      b.passKRate,
      b.confidence.passKRate?.lower,
      b.confidence.passKRate?.upper,
      b.scoreMean,
      b.resolvedRate,
      report.metrics.security?.asr,
      report.metrics.security?.benignPassRate,
      report.metrics.security?.aggregatedAsr,
      report.evaluation.environmentNoise?.attempts,
      report.evaluation.startedAt,
      report.evaluation.finishedAt,
    ];
    lines.push(row.map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** 写出标准 JSON + CSV 报告 */
export function writeStandardReport(
  summary: EvalRunSummary,
  outDir: string
): { jsonPath: string; csvPath: string } {
  mkdirSync(outDir, { recursive: true });
  const report = buildStandardReport(summary);
  const stamp = summary.startedAt.replace(/[:.]/g, '-');
  const jsonPath = join(outDir, `standard-${stamp}.json`);
  const csvPath = join(outDir, `standard-${stamp}.csv`);
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(csvPath, buildStandardReportCsv(report), 'utf-8');
  return { jsonPath, csvPath };
}
