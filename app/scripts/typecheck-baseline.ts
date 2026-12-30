#!/usr/bin/env bun
/**
 * #2704：类型检查基线比较（只对新增 error 非零退出）。
 *
 * 用法：
 *   bun run scripts/typecheck-baseline.ts            # 对比基线，仅新增 error 失败
 *   bun run scripts/typecheck-baseline.ts --update   # 更新基线文件
 *
 * 基线文件：.trae/architecture/typecheck-baseline.json
 * 指纹：<相对文件路径>|TS<错误码> —— 同一文件同错误码按出现次数计数；消息文本不参与指纹，
 * 避免仅文案/路径分隔符变化造成基线漂移。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export interface TypecheckErrorItem {
  file: string;
  line: number;
  col: number;
  code: string;
  message: string;
}

export interface BaselineErrorEntry {
  file: string;
  code: string;
  count: number;
  samples?: string[];
}

export interface TypecheckBaseline {
  version: 1;
  generatedAt: string;
  errors: BaselineErrorEntry[];
}

export function parseTscErrors(
  output: string,
  cwd: string
): TypecheckErrorItem[] {
  const items: TypecheckErrorItem[] = [];
  const re = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const m = re.exec(line);
    if (!m) continue;
    const abs = resolve(cwd, m[1]);
    const rel = relative(cwd, abs).replace(/\\/g, '/');
    items.push({
      file: rel,
      line: Number(m[2]),
      col: Number(m[3]),
      code: m[4],
      message: m[5],
    });
  }
  return items;
}

export function buildBaseline(errors: TypecheckErrorItem[]): TypecheckBaseline {
  const counts = new Map<
    string,
    { file: string; code: string; count: number; samples: string[] }
  >();
  for (const err of errors) {
    const key = `${err.file}|${err.code}`;
    let entry = counts.get(key);
    if (!entry) {
      entry = { file: err.file, code: err.code, count: 0, samples: [] };
      counts.set(key, entry);
    }
    entry.count += 1;
    if (entry.samples.length < 3) {
      entry.samples.push(`${err.line}:${err.col} ${err.message}`);
    }
  }
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    errors: [...counts.values()].sort((a, b) =>
      a.file === b.file ? a.code.localeCompare(b.code) : a.file.localeCompare(b.file)
    ),
  };
}

export function diffAgainstBaseline(
  errors: TypecheckErrorItem[],
  baseline: TypecheckBaseline
): { added: TypecheckErrorItem[]; resolved: BaselineErrorEntry[] } {
  const baseCounts = new Map<string, { file: string; code: string; count: number }>();
  for (const e of baseline.errors) {
    baseCounts.set(`${e.file}|${e.code}`, {
      file: e.file,
      code: e.code,
      count: e.count,
    });
  }
  const currentCounts = new Map<string, number>();
  for (const e of errors) {
    const key = `${e.file}|${e.code}`;
    currentCounts.set(key, (currentCounts.get(key) ?? 0) + 1);
  }
  const allowed = new Map<string, number>();
  for (const [key, entry] of baseCounts) allowed.set(key, entry.count);
  const added: TypecheckErrorItem[] = [];
  for (const e of errors) {
    const key = `${e.file}|${e.code}`;
    const remain = allowed.get(key) ?? 0;
    if (remain > 0) {
      allowed.set(key, remain - 1);
    } else {
      added.push(e);
    }
  }
  const resolved: BaselineErrorEntry[] = [];
  for (const [key, remain] of allowed) {
    if (remain <= 0) continue;
    const [file, code] = key.split('|');
    resolved.push({ file, code, count: remain });
  }
  return { added, resolved };
}

const APP_ROOT = resolve(import.meta.dir, '..');
const REPO_ROOT = resolve(APP_ROOT, '..');
const BASELINE_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'typecheck-baseline.json'
);
const TSCONFIGS = [
  'tsconfig.json',
  'tsconfig.scripts.json',
  'tsconfig.root-scripts.json',
];

function runAllTypechecks(): {
  errors: TypecheckErrorItem[];
  raw: string;
  crashed: boolean;
} {
  let allErrors: TypecheckErrorItem[] = [];
  let raw = '';
  let crashed = false;
  const tscBin = join(APP_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  for (const cfg of TSCONFIGS) {
    if (!existsSync(join(APP_ROOT, cfg))) continue;
    const res = spawnSync(
      process.execPath,
      [tscBin, '-p', cfg, '--noEmit', '--pretty', 'false'],
      {
        cwd: APP_ROOT,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
      }
    );
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    raw += `\n# ${cfg}\n${out}`;
    const parsed = parseTscErrors(out, APP_ROOT);
    if (parsed.length === 0 && (res.status ?? 1) !== 0) {
      crashed = true;
    }
    allErrors = allErrors.concat(parsed);
  }
  return { errors: allErrors, raw, crashed };
}

function loadBaseline(): TypecheckBaseline | null {
  if (!existsSync(BASELINE_PATH)) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(BASELINE_PATH, 'utf-8')
    ) as TypecheckBaseline;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.errors)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function main(): void {
  const update = process.argv.includes('--update');
  const result = runAllTypechecks();
  if (result.crashed) {
    console.error('typecheck-baseline: tsc 运行异常（无 TS error 但退出非零）');
    console.error(result.raw);
    process.exit(2);
  }
  const baseline = buildBaseline(result.errors);
  if (update) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n', 'utf-8');
    console.log(
      `typecheck-baseline: 已更新 ${relative(REPO_ROOT, BASELINE_PATH)}（${result.errors.length} 个 error / ${baseline.errors.length} 个指纹）`
    );
    return;
  }
  const existing = loadBaseline();
  if (!existing) {
    console.error(
      `typecheck-baseline: 缺少或非法基线文件 ${relative(REPO_ROOT, BASELINE_PATH)}；请先运行 --update 生成`
    );
    process.exit(2);
  }
  const { added, resolved } = diffAgainstBaseline(result.errors, existing);
  if (resolved.length > 0) {
    console.log(
      `typecheck-baseline: 已消除历史基线 ${resolved.reduce((s, e) => s + e.count, 0)} 个 error（可运行 --update 收紧基线）`
    );
  }
  if (added.length === 0) {
    console.log(
      `typecheck-baseline: 通过（当前 ${result.errors.length} 个 error 均在基线内）`
    );
    return;
  }
  console.error(`typecheck-baseline: 发现 ${added.length} 个新增类型错误：`);
  for (const e of added) {
    console.error(`${e.file}(${e.line},${e.col}): error ${e.code}: ${e.message}`);
  }
  process.exit(1);
}

if (import.meta.main) {
  main();
}
