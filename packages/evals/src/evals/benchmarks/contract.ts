// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 外部基准适配层契约（2026-12-16）
 *
 * 目标：把 GAIA / SWE-bench / τ-bench / BFCL / AgentDojo / Terminal-Bench 等
 * 国际公开基准统一适配为既有 `EvalTask`，并让报告携带可追溯的题集身份与官方评分口径。
 *
 * 硬约束：
 * - 数据集**不打包入库**：使用本地 manifest + 固定 SHA-256 校验（fail-closed）；
 * - 适配器只做「原始记录 → EvalTask」映射，不重写 runner/scoring/report；
 * - 每条产出的任务必须带 `source` 元数据（由 `makeBenchmarkSource` 构造）。
 */

import type { BenchmarkSource, EvalTask } from '@modules/evals/types.js';

/** manifest 当前 schema 版本 */
export const BENCHMARK_MANIFEST_SCHEMA_VERSION = 1;

/**
 * 本地基准数据 manifest（JSON）。
 *
 * 由用户/评测脚本从官方来源下载数据集后生成；不入库（许可与体积原因）。
 * `recordsFile` 与 manifest 同目录（相对路径），必须匹配 `recordCount` 条 JSONL 记录。
 */
export interface BenchmarkManifest {
  schemaVersion: typeof BENCHMARK_MANIFEST_SCHEMA_VERSION;
  /** 基准标识（与适配器 id 对应，如 bfcl-v3） */
  benchmark: string;
  /** 基准版本/发布年份 */
  version: string;
  /** 数据切片（verified/test/dev/lite 等） */
  split: string;
  /** 数据集许可 */
  license: string;
  /** 官方来源 URL */
  sourceUrl?: string;
  /** 固定修订（git commit / tag / release） */
  revision?: string;
  /**
   * 数据获取时间（ISO 8601，如 `2026-12-17T09:30:00Z`）。
   *
   * 校验只认 ISO 8601（日期或日期时间）：自由文本会让「何时拿的数据」无法比较。
   */
  retrievedAt?: string;
  /** JSONL 数据文件（相对 manifest 目录） */
  recordsFile: string;
  /** 数据文件 SHA-256（64 位十六进制；防静默替换/漂移） */
  sha256: string;
  /** 数据记录条数（与 JSONL 非空行数严格一致） */
  recordCount: number;
  /** 官方评分口径（写入报告，便于横向对比） */
  scoringStandard: string;
  /** 适配器标识（须与 `adapter.id` 一致） */
  adapter: string;
}

/** manifest 校验结果 */
export type BenchmarkManifestValidation =
  | { ok: true; manifest: BenchmarkManifest }
  | { ok: false; errors: string[] };

/** 适配器从原始记录构建任务时可见的来源上下文字段 */
export type BenchmarkSourceContext = Pick<
  BenchmarkManifest,
  | 'benchmark'
  | 'version'
  | 'split'
  | 'license'
  | 'sourceUrl'
  | 'revision'
  | 'retrievedAt'
  | 'scoringStandard'
>;

/**
 * 外部基准适配器接口。
 *
 * 实现位于 `benchmarks/adapters/*`；每个基准一个适配器，负责：
 * ① 记录字段校验（缺失/坏形态 ⇒ 显式抛错，不静默跳过）；
 * ② 生成 `EvalTask`（提示词 / 初始态 / 确定性断言）；
 * ③ 为每条任务附 `makeBenchmarkSource(meta, instanceId)`。
 */
export interface BenchmarkAdapter<TRecord = unknown> {
  /** 适配器唯一标识（如 `bfcl-v3`） */
  readonly id: string;
  /** 人读名称 */
  readonly displayName: string;
  /** 把已解析的 JSONL 记录转换为 EvalTask */
  toTasks(
    records: readonly TRecord[],
    source: BenchmarkSourceContext
  ): EvalTask[];
}

/** 用 manifest 上下文 + 原生实例 ID 构造任务来源元数据 */
export function makeBenchmarkSource(
  source: BenchmarkSourceContext,
  instanceId: string
): BenchmarkSource {
  return {
    benchmark: source.benchmark,
    version: source.version,
    split: source.split,
    instanceId,
    license: source.license,
    ...(source.sourceUrl ? { sourceUrl: source.sourceUrl } : {}),
    ...(source.revision ? { revision: source.revision } : {}),
    ...(source.retrievedAt ? { retrievedAt: source.retrievedAt } : {}),
    ...(source.scoringStandard
      ? { scoringStandard: source.scoringStandard }
      : {}),
  };
}
