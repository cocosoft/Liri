#!/usr/bin/env bun
/**
 * lint-tool-enum-coverage.ts — 「**声明枚举 ⊂ 已实现分支**」棘轮门禁（2026-11-28）
 *
 * 背景（11-26 盘点 §15.3 / §9 建议第 10 条）：参数的 `enum` 是**能力声明**，模型会据此
 * 调用；若某取值在实现里没有任何分支（或只有桩），模型就被声明"吸引"去做白跑一轮的调用
 * （真机 `pdf action=extract`、`monitor metric=disk`）。
 *
 * 判据（棘轮：只拦增量）：
 * - 扫描面与 `lint-tool-schema` 同源（`app/src/tools` + `knowledge/tools` + `packages/tool-*\/src`）；
 * - 抽取每个 `enum: [ … ]` 的字符串取值；
 * - 每个取值必须能在**同文件**找到 `case '<值>':` / `=== '<值>'` / `includes('<值>')` 之一；
 *   找不到 ⇒ 记为「未覆盖」（`<文件>#<值>`）；
 * - 存量未覆盖全部收编基线（不追溯清理）；**新增**未覆盖 ⇒ exit 1。
 *
 * fail-closed（AR-3，与 `lint-tool-governance` 同口径）：
 * - 扫不到任何源文件 / 扫不到任何 `enum` ⇒ exit 1（防扫描面或解析静默失效，不得当作通过）；
 * - 基线缺失 / JSON 解析失败 ⇒ exit 1。
 *
 * 用法：
 *   bun run lint:tool-enum-coverage
 *   bun run scripts/lint-tool-enum-coverage.ts --update --reason "<收编理由>"
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)); // app/scripts
const APP_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(APP_DIR, '..');
const BASELINE = process.env.TOOL_ENUM_BASELINE
  ? resolve(process.env.TOOL_ENUM_BASELINE)
  : join(REPO_ROOT, '.trae', 'architecture', 'tool-enum-coverage-baseline.json');

const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', 'tests']);
const EXTS = new Set(['.ts', '.tsx']);

/** 扫描面（与 `lint-tool-schema.ts` 同源，避免"搬目录即静默少检"） */
function resolveScanDirs(): string[] {
  const dirs = [
    join(APP_DIR, 'src', 'tools'),
    join(APP_DIR, 'src', 'knowledge', 'tools'),
  ];
  const packagesDir = join(APP_DIR, '..', 'packages');
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('tool-')) continue;
      const src = join(packagesDir, entry.name, 'src');
      if (existsSync(src)) dirs.push(src);
    }
  }
  return dirs.filter((d) => existsSync(d));
}

function collectFiles(dirs: string[]): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        walk(abs);
        continue;
      }
      if (!EXTS.has(entry.name.slice(entry.name.lastIndexOf('.')))) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      out.push({
        file: relative(REPO_ROOT, abs).split('\\').join('/'),
        text: readFileSync(abs, 'utf8'),
      });
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}

const ENUM_BLOCK_RE = /enum\s*:\s*\[([^\]]*)\]/g;
const STRING_LITERAL_RE = /['"]([^'"\n]+)['"]/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 某取值是否在文件里存在**分支**（case / 严格相等 / includes） */
function hasBranch(text: string, value: string): boolean {
  const v = escapeRegExp(value);
  return (
    new RegExp(`case\\s+['"]${v}['"]\\s*:`).test(text) ||
    new RegExp(`===\\s*['"]${v}['"]`).test(text) ||
    new RegExp(`includes\\(\\s*['"]${v}['"]\\s*\\)`).test(text)
  );
}

interface ScanResult {
  files: number;
  enumBlocks: number;
  uncovered: string[];
}

function scan(): ScanResult {
  const files = collectFiles(resolveScanDirs());
  const uncovered = new Set<string>();
  let enumBlocks = 0;
  for (const { file, text } of files) {
    ENUM_BLOCK_RE.lastIndex = 0;
    let block: RegExpExecArray | null;
    while ((block = ENUM_BLOCK_RE.exec(text)) !== null) {
      const values: string[] = [];
      STRING_LITERAL_RE.lastIndex = 0;
      let lit: RegExpExecArray | null;
      while ((lit = STRING_LITERAL_RE.exec(block[1])) !== null) {
        if (!values.includes(lit[1])) values.push(lit[1]);
      }
      if (values.length === 0) continue;
      enumBlocks += 1;
      for (const value of values) {
        if (!hasBranch(text, value)) uncovered.add(`${file}#${value}`);
      }
    }
  }
  return {
    files: files.length,
    enumBlocks,
    uncovered: [...uncovered].sort(),
  };
}

const wantUpdate = process.argv.includes('--update');
const result = scan();

if (result.files === 0 || result.enumBlocks === 0) {
  // AR-3：扫描面或解析失效时不得静默"通过"
  console.error(
    `❌ [tool-enum-coverage] 未扫描到${result.files === 0 ? '任何源文件' : '任何 enum 声明'}（扫描面/解析可能失效）⇒ 视为失败，不当作通过`
  );
  process.exit(1);
}

if (wantUpdate) {
  const reasonArg = process.argv.find((a) => a.startsWith('--reason='));
  const reasonIdx = process.argv.indexOf('--reason');
  const reason = (
    reasonArg?.slice('--reason='.length) ??
    (reasonIdx >= 0 ? (process.argv[reasonIdx + 1] ?? '') : '')
  ).trim();
  if (!reason) {
    console.error(
      '❌ `--update` 必须带 `--reason "<收编理由>"`（说明这些未覆盖项为何可接受）'
    );
    process.exit(2);
  }
  writeFileSync(
    BASELINE,
    `${JSON.stringify(
      {
        version: 1,
        note: '工具参数 enum 取值 → 同文件未找到 case/===/includes 分支的清单（只拦增量，不追溯）',
        reason,
        generatedAt: new Date().toISOString(),
        uncovered: result.uncovered,
      },
      null,
      2
    )}\n`
  );
  console.log(
    `✅ [tool-enum-coverage] 基线已重生成: ${BASELINE}（未覆盖 ${result.uncovered.length} 条）`
  );
  console.log(`   理由: ${reason}`);
  process.exit(0);
}

interface Baseline {
  version: number;
  uncovered: string[];
}
let baseline: Baseline;
try {
  baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline;
  if (!Array.isArray(baseline.uncovered)) throw new Error('uncovered 字段缺失');
} catch (error) {
  console.error(
    `❌ [tool-enum-coverage] 基线不可用（${BASELINE}）：${String(error)}；首次生成：--update --reason "<理由>"`
  );
  process.exit(1);
}

const baseSet = new Set(baseline.uncovered);
const added = result.uncovered.filter((v) => !baseSet.has(v));
const stale = baseline.uncovered.filter((v) => !result.uncovered.includes(v));

console.log('=== 工具参数枚举 ⊂ 已实现分支（棘轮） ===');
console.log(
  `扫描 ${result.files} 文件 · enum 块 ${result.enumBlocks} · 未覆盖 ${result.uncovered.length}（基线 ${baseline.uncovered.length}）`
);

if (stale.length > 0) {
  console.log(`ℹ️ 基线中 ${stale.length} 条已消失（可下调基线锁定成果）:`);
  for (const item of stale.slice(0, 10)) console.log(`  - ${item}`);
}

if (added.length > 0) {
  console.error(`❌ 新增未覆盖的枚举取值（${added.length} 处）:`);
  for (const item of added) console.error(`  - ${item}`);
  console.error(
    '处置：补实现分支，或把该取值从 `enum` 摘掉；确属委托实现（如 sidecar）⇒ 先登记豁免说明再 --update 基线'
  );
  process.exit(1);
}

console.log('✅ 未新增未覆盖枚举（棘轮维持）');
