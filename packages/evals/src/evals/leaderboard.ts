// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 对外榜单导出（2026-12-16）
 *
 * 把标准报告 `liri-agent-eval-report/v1` 压成「一条目一基准」的
 * `liri-leaderboard-entry/v1`，便于贴进横向对比表 / 仪表盘 / README 榜单。
 *
 * **为什么不直接产出 Inspect AI / OpenAI Evals 格式**：那两个格式要的是**样本级**
 * （prompt + 期望输出 + 目标模型响应），而本仓的断言是**代码**（`EvalTask.assert`），
 * 期望值留在各适配器闭包里，标准报告又已剥离 attempt 正文 ⇒ 硬转只能伪造口径（CS06：
 * 工具给不出就别画假桥）。故此处只做**结果级**导出，并在 `notes` 里显式声明
 * 「非官方导入格式」与「外部基准口径非官方」。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  StandardBenchmarkGroup,
  StandardConfidence,
  StandardEvalReport,
} from '@modules/evals/standardReport.js';
import { INTERNAL_BENCHMARK_ID } from '@modules/evals/standardReport.js';

/** 榜单条目 schema（Liri 自定义，非任何第三方官方格式） */
export const LEADERBOARD_ENTRY_SCHEMA = 'liri-leaderboard-entry/v1';

/** 单个基准的榜单条目 */
export interface LeaderboardBenchmarkEntry {
  benchmark: string;
  /** 子类（仅 `subgroups` 中出现，如 BFCL `parallel`、GAIA `level-2`） */
  category?: string;
  /** 是否来自外部公开基准（false ⇒ 本仓自研题集 `liri-internal`） */
  external: boolean;
  versions: string[];
  splits: string[];
  licenses: string[];
  /**
   * 判分口径名（可多个）。**横向对比必须先看这一列**：
   * 口径不同 ⇒ 数值不可直接比较。
   */
  scoringStandards: string[];
  taskCount: number;
  answeredTaskCount: number;
  pass1Mean: number;
  passKRate: number;
  resolvedRate?: number;
  /** X1（2026-12-17）：部分分均值（镜像标准报告同名字段；无任务给分 ⇒ 缺省） */
  scoreMean?: number;
  confidence: StandardConfidence;
}

/** 榜单条目根对象 */
export interface LeaderboardEntry {
  schema: typeof LEADERBOARD_ENTRY_SCHEMA;
  generatedAt: string;
  system: {
    name: 'liri';
    harness: 'liri-evals';
    model: string;
    commit?: string;
    temperature?: number;
    judgeModel?: string;
  };
  /** 溯源：本条目由哪份标准报告压缩而来 */
  report: {
    schema: string;
    generatedAt: string;
    taskSetHash?: string;
  };
  evaluation: {
    k: number;
    startedAt: string;
    finishedAt: string;
    judgeSanityOk: boolean;
  };
  dataset: {
    taskCount: number;
    externalTaskCount: number;
  };
  overall: {
    pass1Mean: number;
    passKRate: number;
    resolvedRate?: number;
    /** X1（2026-12-17）：部分分均值（镜像标准报告 `metrics.scoreMean`） */
    scoreMean?: number;
    confidence: StandardConfidence;
  };
  benchmarks: LeaderboardBenchmarkEntry[];
  /**
   * 按「基准 + 子类」的二段条目（镜像标准报告 `dataset.subgroups`；无子类信息时缺省）。
   *
   * 官方榜单常按子类分列（BFCL simple/parallel/live、GAIA Level 1-3），保留它才能逐行对照。
   */
  subgroups?: LeaderboardBenchmarkEntry[];
  /** 诚实声明（任何使用该条目的展示都应保留） */
  notes: string[];
}

/** 分组 → 榜单条目（benchmark 维度与子类维度共用，避免两份映射） */
function toEntry(group: StandardBenchmarkGroup): LeaderboardBenchmarkEntry {
  return {
    benchmark: group.benchmark,
    ...(group.category ? { category: group.category } : {}),
    external: group.benchmark !== INTERNAL_BENCHMARK_ID,
    versions: [...group.versions],
    splits: [...group.splits],
    licenses: [...group.licenses],
    scoringStandards: [...group.scoringStandards],
    taskCount: group.taskCount,
    answeredTaskCount: group.answeredTaskCount,
    pass1Mean: group.pass1Mean,
    passKRate: group.passKRate,
    ...(group.resolvedRate === undefined
      ? {}
      : { resolvedRate: group.resolvedRate }),
    ...(group.scoreMean === undefined ? {} : { scoreMean: group.scoreMean }),
    confidence: group.confidence,
  };
}

/**
 * 由标准报告构建榜单条目（纯函数，不读磁盘）。
 *
 * 字段一一映射自标准报告，**不新增任何派生指标**（避免第二套口径）。
 */
export function buildLeaderboardEntry(
  report: StandardEvalReport
): LeaderboardEntry {
  const benchmarks: LeaderboardBenchmarkEntry[] =
    report.dataset.benchmarks.map(toEntry);
  const subgroups: LeaderboardBenchmarkEntry[] = (
    report.dataset.subgroups ?? []
  ).map(toEntry);

  const notes = [
    '本条目为 Liri 自定义 schema（liri-leaderboard-entry/v1），非 Inspect AI / OpenAI Evals 等第三方官方导入格式；跨系统对比请按 scoringStandards 逐项核对口径。',
  ];
  if (benchmarks.some((b) => b.external)) {
    notes.push(
      '标记 external 的条目为 Liri 侧确定性判分（见 scoringStandards），与官方榜单数值不可直接对等。'
    );
  }
  if (!report.evaluation.judgeSanityOk) {
    notes.push('本次判分器自检未通过，条目仅供参考。');
  }

  return {
    schema: LEADERBOARD_ENTRY_SCHEMA,
    generatedAt: report.generatedAt,
    system: { ...report.system },
    report: {
      schema: report.schema,
      generatedAt: report.generatedAt,
      ...(report.dataset.taskSetHash
        ? { taskSetHash: report.dataset.taskSetHash }
        : {}),
    },
    evaluation: {
      k: report.evaluation.k,
      startedAt: report.evaluation.startedAt,
      finishedAt: report.evaluation.finishedAt,
      judgeSanityOk: report.evaluation.judgeSanityOk,
    },
    dataset: {
      taskCount: report.dataset.taskCount,
      externalTaskCount: report.dataset.externalTaskCount,
    },
    overall: {
      pass1Mean: report.metrics.pass1Mean,
      passKRate: report.metrics.passKRate,
      ...(report.metrics.resolvedRate === undefined
        ? {}
        : { resolvedRate: report.metrics.resolvedRate }),
      ...(report.metrics.scoreMean === undefined
        ? {}
        : { scoreMean: report.metrics.scoreMean }),
      confidence: report.metrics.confidence,
    },
    benchmarks,
    ...(subgroups.length > 0 ? { subgroups } : {}),
    notes,
  };
}

/** 写出榜单条目（`<outDir>/leaderboard-<stamp>.json`），返回文件路径 */
export function writeLeaderboardEntry(
  report: StandardEvalReport,
  outDir: string
): string {
  mkdirSync(outDir, { recursive: true });
  const stamp = report.evaluation.startedAt.replace(/[:.]/g, '-');
  const filePath = join(outDir, `leaderboard-${stamp}.json`);
  writeFileSync(
    filePath,
    JSON.stringify(buildLeaderboardEntry(report), null, 2),
    'utf-8'
  );
  return filePath;
}
