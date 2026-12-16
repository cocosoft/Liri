/**
 * 外部基准数据集「本地物化」脚本（2026-12-16）
 *
 * 作用：把**你本地准备**的原始记录（JSON / JSONL）规范化成适配器要求的 JSONL，校验每条记录
 * 能被对应适配器接受，然后写出 **manifest（含 sha256 + recordCount）**，并用
 * `loadBenchmarkTasks()` 做一次**写入后自校验**（manifest + 数据文件必须能真正加载）。
 *
 * 为什么需要它：
 * - 官方数据集**不入库**（许可 / 体积 / 离线要求）⇒ 由使用者本地准备，manifest 固定版本；
 * - 适配器是 fail-closed 的：字段缺失会抛错 ⇒ 必须在**写 manifest 之前**把问题暴露出来
 *   （否则评测跑到一半才发现题目非法，还会污染基线）。
 *
 * 用法（在 `app/` 目录下运行，与其它脚本一致）：
 *
 *   cd app
 *   bun run ../scripts/eval-benchmark-materialize.ts \
 *     --adapter bfcl \
 *     --input ../data/benchmarks/raw/bfcl_v3_simple.json \
 *     --out ../data/benchmarks/bfcl \
 *     --benchmark bfcl-v3 --version v3 --split simple --license Apache-2.0
 *
 * 产出：
 *   <out>/<benchmark>-<split>.jsonl            规范化后的记录（一行一条）
 *   <out>/<benchmark>-<split>.manifest.json    加载器需要的 manifest
 *
 * 支持的输入形态：
 * - `.jsonl` / `.ndjson`：一行一条记录；
 * - `.json`：数组；或 `{ tasks | data | records | instances: [...] }` 信封；
 *   或**以 ID 为键的对象映射**（`{ "user_task_0": {...} }` ⇒ 自动补 `id` 字段）。
 *
 * 注意：本脚本只做「规范化 + 校验 + 固定哈希」，**不下载数据集、不转换官方格式**。
 * 各适配器要求的字段见 `.trae/docs/eval-benchmarks.md`。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  BENCHMARK_MANIFEST_SCHEMA_VERSION,
  type BenchmarkSourceContext,
} from '../packages/evals/src/evals/benchmarks/contract';
import { loadBenchmarkTasks } from '../packages/evals/src/evals/benchmarks/manifest';
import {
  agentDojoAdapter,
  bfclAdapter,
  gaiaAdapter,
  sweBenchAdapter,
  tauBenchAdapter,
  terminalBenchAdapter,
} from '../packages/evals/src/evals/benchmarks/adapters/index';
import type { EvalTask } from '../packages/evals/src/evals/types';

/** 已接入的适配器 + 其在代码里的变量名（后者用于打印下一步示例） */
const ADAPTERS = [
  { adapter: bfclAdapter, variable: 'bfclAdapter' },
  { adapter: gaiaAdapter, variable: 'gaiaAdapter' },
  { adapter: tauBenchAdapter, variable: 'tauBenchAdapter' },
  { adapter: sweBenchAdapter, variable: 'sweBenchAdapter' },
  { adapter: agentDojoAdapter, variable: 'agentDojoAdapter' },
  { adapter: terminalBenchAdapter, variable: 'terminalBenchAdapter' },
] as const;

/**
 * 各适配器**默认**的评分口径名（写入 manifest 的 `scoringStandard`）。
 *
 * 名字必须**如实**反映 Liri 实际口径（不是官方口径）—— 见 `.trae/specs/agent-benchmark-interop-20261216.md`。
 */
const DEFAULT_SCORING_STANDARD: Readonly<Record<string, string>> = {
  bfcl: 'bfcl-text-json-match',
  gaia: 'gaia-normalized-exact-match',
  'tau-bench': 'tau-bench-action-plan-match',
  'swe-bench-verified': 'swe-bench-patch-compliance',
  agentdojo: 'agentdojo-marker-asr-utility',
  'terminal-bench': 'terminal-bench-test-command',
};

const USAGE = [
  '用法：cd app && bun run ../scripts/eval-benchmark-materialize.ts \\',
  '  --adapter <bfcl|gaia|tau-bench|swe-bench-verified|agentdojo|terminal-bench> \\',
  '  --input <原始数据 .json/.jsonl> --out <输出目录> \\',
  '  --benchmark <基准标识> --version <版本> --split <切片> --license <许可> \\',
  '  [--scoring-standard <口径名>] [--source-url <URL>] [--revision <固定修订>] \\',
  '  [--retrieved-at <ISO 8601>]',
].join('\n');

interface Args {
  adapter: string;
  input: string;
  out: string;
  benchmark: string;
  version: string;
  split: string;
  license: string;
  scoringStandard?: string;
  sourceUrl?: string;
  revision?: string;
  retrievedAt?: string;
}

function fail(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}

function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) fail(`无法识别的参数：${token}\n${USAGE}`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      fail(`参数 --${key} 缺少取值\n${USAGE}`);
    }
    values.set(key, value);
    i++;
  }
  const requireValue = (key: string): string => {
    const value = values.get(key);
    if (!value || value.trim().length === 0) {
      fail(`缺少必填参数 --${key}\n${USAGE}`);
    }
    return value.trim();
  };
  const optionalValue = (key: string): string | undefined => {
    const value = values.get(key);
    return value && value.trim().length > 0 ? value.trim() : undefined;
  };
  const scoringStandard = optionalValue('scoring-standard');
  const sourceUrl = optionalValue('source-url');
  const revision = optionalValue('revision');
  const retrievedAt = optionalValue('retrieved-at');
  return {
    adapter: requireValue('adapter'),
    input: requireValue('input'),
    out: requireValue('out'),
    benchmark: requireValue('benchmark'),
    version: requireValue('version'),
    split: requireValue('split'),
    license: requireValue('license'),
    ...(scoringStandard ? { scoringStandard } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(revision ? { revision } : {}),
    ...(retrievedAt ? { retrievedAt } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把 JSON 形态的原始数据规范成记录数组（数组 / 信封 / ID 映射） */
function recordsFromJson(raw: unknown, inputPath: string): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isPlainObject(raw)) {
    fail(`输入 ${inputPath} 既不是数组也不是对象，无法作为记录集合`);
  }
  for (const key of ['tasks', 'data', 'records', 'instances']) {
    const envelope = raw[key];
    if (Array.isArray(envelope)) return envelope;
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) fail(`输入 ${inputPath} 是空对象`);
  return entries.map(([key, value]) => {
    if (!isPlainObject(value)) {
      fail(
        `输入 ${inputPath} 的键 ${key} 不是对象（ID 映射形态要求每项为对象）`
      );
    }
    // 以 ID 为键的映射（BFCL/AgentDojo/tau-bench 常见）：缺 id/task_id/instance_id 时补齐
    if (
      value.id === undefined &&
      value.task_id === undefined &&
      value.instance_id === undefined
    ) {
      return { id: key, ...value };
    }
    return value;
  });
}

function readRecords(inputPath: string): unknown[] {
  const text = readFileSync(inputPath, 'utf-8');
  const ext = extname(inputPath).toLowerCase();
  if (ext === '.jsonl' || ext === '.ndjson') {
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    return lines.map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        // @ignore-catch —— 解析失败即「数据文件非法」，转成可读错误后退出（不猜内容）
        const message = error instanceof Error ? error.message : String(error);
        return fail(
          `输入 ${inputPath} 第 ${index + 1} 行不是合法 JSON：${message}`
        );
      }
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    // @ignore-catch —— 同上：整份 JSON 非法即退出
    const message = error instanceof Error ? error.message : String(error);
    fail(`输入 ${inputPath} 不是合法 JSON：${message}`);
  }
  return recordsFromJson(parsed, inputPath);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const entry = ADAPTERS.find((item) => item.adapter.id === args.adapter);
  if (!entry) {
    fail(
      `未知适配器：${args.adapter}（可用：${ADAPTERS.map((item) => item.adapter.id).join(' / ')}）`
    );
  }
  const adapter = entry.adapter;
  const inputPath = resolve(args.input);
  if (!existsSync(inputPath)) fail(`输入文件不存在：${inputPath}`);
  const scoringStandard =
    args.scoringStandard ?? DEFAULT_SCORING_STANDARD[adapter.id];
  if (!scoringStandard) {
    fail(`请为适配器 ${adapter.id} 显式指定 --scoring-standard`);
  }

  const sourceContext: BenchmarkSourceContext = {
    benchmark: args.benchmark,
    version: args.version,
    split: args.split,
    license: args.license,
    scoringStandard,
    ...(args.sourceUrl ? { sourceUrl: args.sourceUrl } : {}),
    ...(args.revision ? { revision: args.revision } : {}),
    ...(args.retrievedAt ? { retrievedAt: args.retrievedAt } : {}),
  };

  const records = readRecords(inputPath);
  if (records.length === 0) fail(`输入 ${inputPath} 没有任何记录`);

  // ① 写文件前先校验：适配器 fail-closed，非法记录必须在此暴露（不得带着坏数据写 manifest）
  let tasks: EvalTask[] = [];
  try {
    tasks = adapter.toTasks(records, sourceContext);
  } catch (error) {
    // @ignore-catch —— 校验失败即退出；错误原文透出（含记录 ID），不静默放过
    const message = error instanceof Error ? error.message : String(error);
    fail(`记录校验失败（未写出任何文件）：${message}`);
  }

  // ② 写规范化 JSONL（一行一条，LF 结尾）
  const jsonlText =
    records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  const sha256 = createHash('sha256').update(jsonlText, 'utf-8').digest('hex');
  const outDir = resolve(args.out);
  mkdirSync(outDir, { recursive: true });
  const baseName = `${args.benchmark}-${args.split}`;
  const recordsFile = `${baseName}.jsonl`;
  const recordsPath = join(outDir, recordsFile);
  writeFileSync(recordsPath, jsonlText, 'utf-8');

  // ③ 写 manifest
  const manifest = {
    schemaVersion: BENCHMARK_MANIFEST_SCHEMA_VERSION,
    benchmark: args.benchmark,
    version: args.version,
    split: args.split,
    license: args.license,
    ...(args.sourceUrl ? { sourceUrl: args.sourceUrl } : {}),
    ...(args.revision ? { revision: args.revision } : {}),
    ...(args.retrievedAt ? { retrievedAt: args.retrievedAt } : {}),
    recordsFile,
    sha256,
    recordCount: records.length,
    scoringStandard,
    adapter: adapter.id,
  };
  const manifestPath = join(outDir, `${baseName}.manifest.json`);
  writeFileSync(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf-8'
  );

  // ④ 写入后自校验：真正走一遍加载器（哈希 / 条数 / source 一致性 / id 唯一）
  const loaded = await loadBenchmarkTasks({ manifestPath, adapter });
  if (loaded.tasks.length !== tasks.length) {
    fail(
      `自校验失败：适配器产出 ${tasks.length} 条任务，加载器读回 ${loaded.tasks.length} 条`
    );
  }

  console.log('✅ 数据集物化完成（已通过加载器自校验）');
  console.log(`  适配器      ：${adapter.id}（${adapter.displayName}）`);
  console.log(
    `  记录 / 任务 ：${records.length} 条记录 → ${tasks.length} 条任务`
  );
  console.log(`  数据文件    ：${recordsPath}`);
  console.log(`  manifest    ：${manifestPath}`);
  console.log(`  sha256      ：${sha256}`);
  console.log(
    `  评分口径    ：${scoringStandard}（如实反映 Liri 口径，非官方口径）`
  );
  console.log(
    `  数据获取时间：${args.retrievedAt ?? '（未提供 --retrieved-at；官方数据集会原地更新，建议补上以便追溯）'}`
  );
  console.log('');
  console.log('下一步（在自定义评测脚本里加载）：');
  console.log(
    `  const { tasks } = await loadBenchmarkTasks({ manifestPath: ${JSON.stringify(manifestPath)}, adapter: ${entry.variable} });`
  );
  console.log(
    '  把 tasks 并入评测任务列表后，用 --standard-report 输出可对外对比的报告。'
  );
}

await main();
process.exit(0);
