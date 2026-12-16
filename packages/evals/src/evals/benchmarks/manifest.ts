// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 外部基准 manifest 校验与 JSONL 加载（2026-12-16）
 *
 * 设计取向（CS03/CS06）：
 * - **fail-closed**：manifest / 数据文件 / SHA-256 / 条数 / 任务 `source` 任一不符合即显式抛错；
 * - **不联网**：数据集必须本地准备（manifest + recordsFile），工具不自动下载；
 * - **不打包大文件**：仓库只提交 manifest 模板/测试 fixture，不提交官方数据集本体。
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { EvalTask } from '@modules/evals/types.js';
import {
  BENCHMARK_MANIFEST_SCHEMA_VERSION,
  type BenchmarkAdapter,
  type BenchmarkManifest,
  type BenchmarkManifestValidation,
} from '@modules/evals/benchmarks/contract.js';

const SHA256_RE = /^[0-9a-f]{64}$/i;
/**
 * 切片名形态（X6，2026-12-17）：只允许字母/数字/`._-`，且不得以分隔符开头。
 *
 * 为什么不让它自由填：`split` 会进报告的基准分组键，`"test v2"` 这类带空格/括号的写法
 * 会让同一份数据在报告里分裂成两个基准分组（且拼不进文件名）。这里**只校验形态**，
 * 官方切片名仍由调用方如实提供（不维护「官方 split 白名单」，避免把猜测写进校验）。
 */
const SPLIT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** ISO 8601（日期，或日期+时间，可带毫秒与时区） */
const ISO8601_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(
  source: Record<string, unknown>,
  key: string,
  errors: string[]
): string | undefined {
  const value = source[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push(`${key} 必须是非空字符串`);
    return undefined;
  }
  return value.trim();
}

/** 校验 manifest JSON（纯函数；不读文件、不抛异常） */
export function validateBenchmarkManifest(
  raw: unknown
): BenchmarkManifestValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ['manifest 必须是 JSON 对象'] };
  }
  if (raw.schemaVersion !== BENCHMARK_MANIFEST_SCHEMA_VERSION) {
    errors.push(
      `schemaVersion 必须为 ${BENCHMARK_MANIFEST_SCHEMA_VERSION}（当前：${String(raw.schemaVersion)}）`
    );
  }
  const benchmark = nonEmptyString(raw, 'benchmark', errors);
  const version = nonEmptyString(raw, 'version', errors);
  const split = nonEmptyString(raw, 'split', errors);
  const license = nonEmptyString(raw, 'license', errors);
  const recordsFile = nonEmptyString(raw, 'recordsFile', errors);
  const scoringStandard = nonEmptyString(raw, 'scoringStandard', errors);
  const adapter = nonEmptyString(raw, 'adapter', errors);
  const sha256 = nonEmptyString(raw, 'sha256', errors);
  const recordCount = raw.recordCount;

  if (sha256 !== undefined && !SHA256_RE.test(sha256)) {
    errors.push('sha256 必须是 64 位十六进制字符串');
  }
  if (split !== undefined && !SPLIT_RE.test(split)) {
    errors.push(
      `split 只允许字母/数字/._-（≤40 字符，不以分隔符开头；当前：${split}）`
    );
  }
  if (
    typeof recordCount !== 'number' ||
    !Number.isInteger(recordCount) ||
    recordCount < 0
  ) {
    errors.push('recordCount 必须是非负整数');
  }
  if (
    recordsFile !== undefined &&
    (isAbsolute(recordsFile) ||
      recordsFile.split(/[\\/]+/).some((part) => part === '..'))
  ) {
    errors.push(
      'recordsFile 必须是 manifest 目录下的相对路径（不得绝对路径或 ..）'
    );
  }
  const optionalString = (
    key: 'sourceUrl' | 'revision' | 'retrievedAt'
  ): string | undefined => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.trim().length === 0) {
      errors.push(`${key} 若提供须为非空字符串`);
      return undefined;
    }
    return v.trim();
  };
  const sourceUrl = optionalString('sourceUrl');
  const revision = optionalString('revision');
  const retrievedAt = optionalString('retrievedAt');
  if (retrievedAt !== undefined && !ISO8601_RE.test(retrievedAt)) {
    errors.push(
      `retrievedAt 必须是 ISO 8601（如 2026-12-17 或 2026-12-17T09:30:00Z；当前：${retrievedAt}）`
    );
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: {
      schemaVersion: BENCHMARK_MANIFEST_SCHEMA_VERSION,
      benchmark: benchmark!,
      version: version!,
      split: split!,
      license: license!,
      recordsFile: recordsFile!,
      sha256: sha256!,
      recordCount: recordCount as number,
      scoringStandard: scoringStandard!,
      adapter: adapter!,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(revision ? { revision } : {}),
      ...(retrievedAt ? { retrievedAt } : {}),
    },
  };
}

function resolveDatasetPath(manifestDir: string, recordsFile: string): string {
  const resolved = resolve(manifestDir, recordsFile);
  const rel = relative(manifestDir, resolved);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(
      `[benchmark] recordsFile 越出 manifest 目录：${recordsFile}`
    );
  }
  return resolved;
}

function parseJsonLine(line: string, lineNumber: number): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[benchmark] recordsFile 第 ${lineNumber} 行 JSON 解析失败：${message}`
    );
  }
}

function assertTaskSources(
  tasks: readonly EvalTask[],
  manifest: BenchmarkManifest
): void {
  const seen = new Set<string>();
  for (const task of tasks) {
    if (!task.id || !task.id.trim()) {
      throw new Error('[benchmark] 适配器产出了空 id 的任务');
    }
    if (seen.has(task.id)) {
      throw new Error(`[benchmark] 适配器产出重复任务 id：${task.id}`);
    }
    seen.add(task.id);
    const s = task.source;
    if (!s) {
      throw new Error(
        `[benchmark] 外部基准任务缺少 source 元数据：${task.id}（须用 makeBenchmarkSource）`
      );
    }
    if (
      s.benchmark !== manifest.benchmark ||
      s.version !== manifest.version ||
      s.split !== manifest.split ||
      s.license !== manifest.license ||
      (s.revision ?? undefined) !== (manifest.revision ?? undefined) ||
      (s.retrievedAt ?? undefined) !== (manifest.retrievedAt ?? undefined) ||
      (s.scoringStandard ?? undefined) !== manifest.scoringStandard
    ) {
      throw new Error(
        `[benchmark] 任务 source 与 manifest 不一致：${task.id}（禁止伪造/漂移基准来源）`
      );
    }
    if (!s.instanceId || !s.instanceId.trim()) {
      throw new Error(`[benchmark] 任务 source.instanceId 为空：${task.id}`);
    }
  }
}

/** 加载结果 */
export interface LoadedBenchmarkTasks {
  manifest: BenchmarkManifest;
  manifestDir: string;
  recordsPath: string;
  tasks: EvalTask[];
}

/**
 * 校验本地 manifest + JSONL 数据集，并用适配器转换为 EvalTask。
 *
 * 步骤全部 fail-closed：manifest 字段 → 适配器匹配 → 路径边界 → SHA-256 →
 * 行数/JSON → recordCount → 适配器输出（id 唯一 + source 与 manifest 一致）。
 */
export async function loadBenchmarkTasks<TRecord = unknown>(options: {
  manifestPath: string;
  adapter: BenchmarkAdapter<TRecord>;
}): Promise<LoadedBenchmarkTasks> {
  const manifestPath = resolve(options.manifestPath);
  const manifestDir = resolve(manifestPath, '..');
  const manifestText = await readFile(manifestPath, 'utf-8');
  const parsedManifest = parseJsonLine(manifestText, 0);
  const validation = validateBenchmarkManifest(parsedManifest);
  if (!validation.ok) {
    throw new Error(
      `[benchmark] manifest 校验失败：${validation.errors.join('；')}`
    );
  }
  const manifest = validation.manifest;
  if (manifest.adapter !== options.adapter.id) {
    throw new Error(
      `[benchmark] 适配器不匹配：manifest=${manifest.adapter} / adapter=${options.adapter.id}`
    );
  }

  const recordsPath = resolveDatasetPath(manifestDir, manifest.recordsFile);
  const recordsBuffer = await readFile(recordsPath);
  const digest = createHash('sha256').update(recordsBuffer).digest('hex');
  if (digest.toLowerCase() !== manifest.sha256.toLowerCase()) {
    throw new Error(
      `[benchmark] 数据集 SHA-256 不匹配：期望 ${manifest.sha256}，实际 ${digest}`
    );
  }

  const recordsText = recordsBuffer.toString('utf-8');
  const lines = recordsText
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length !== manifest.recordCount) {
    throw new Error(
      `[benchmark] 记录条数不匹配：manifest=${manifest.recordCount}，实际=${lines.length}`
    );
  }
  const records = lines.map((line, index) =>
    parseJsonLine(line, index + 1)
  ) as TRecord[];

  const tasks = options.adapter.toTasks(records, {
    benchmark: manifest.benchmark,
    version: manifest.version,
    split: manifest.split,
    license: manifest.license,
    ...(manifest.sourceUrl ? { sourceUrl: manifest.sourceUrl } : {}),
    ...(manifest.revision ? { revision: manifest.revision } : {}),
    ...(manifest.retrievedAt ? { retrievedAt: manifest.retrievedAt } : {}),
    scoringStandard: manifest.scoringStandard,
  });
  assertTaskSources(tasks, manifest);

  return { manifest, manifestDir, recordsPath, tasks };
}
