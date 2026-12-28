#!/usr/bin/env bun
/**
 * lint-package-graph.ts — packages/* 包级依赖图门禁（P0-2 / issue #76）
 *
 * 为什么需要它：`check:circular` 只扫描 `app/src`，看不到 `packages/*` 之间的包级环；
 * 45 个包的 `package.json` 也长期与真实 import 不一致（依赖未声明）。
 *
 * 判据：
 *   1. 扫描 `packages/*` 的 `src/**\/*.{ts,tsx}`（排除测试 / node_modules / dist），
 *      用 TypeScript AST 提取真实的 import / export / import() / require；
 *      注释、字符串中的提及不计入；`import type` / `export type` 记为 type-only。
 *   2. 运行时 SCC 环、类型包含（runtime + type）SCC 环、未声明的跨包依赖分别与基线对比：
 *      - 新增环 / 新增未声明依赖 ⇒ exit 1；
 *      - 基线条目已过期 ⇒ exit 1（fail-closed）；
 *      - 基线中已消失的条目 ⇒ 仅提示可下调基线。
 *   3. 基线缺失 / 解析失败 ⇒ exit 1（fail-closed）。
 *
 * 基线：`.trae/architecture/package-graph-baseline.json`
 * 收编：`bun run ../scripts/lint-package-graph.ts --update --reason "<理由>" [--expires=YYYY-MM-DD]`
 * 可测试性：`PYAPP_PROJECT_DIR` 可指向临时工程树。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  comparePackageGraph,
  extractPackageImports,
  findPackageCycles,
  type PackageGraphBaseline,
  type PackageGraphBaselineCycleEntry,
  type PackageImportFile,
} from './lib/packageGraphCore';

const REPO_ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : resolve(import.meta.dir, '..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const BASELINE = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'package-graph-baseline.json'
);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);
const SCAN_EXTS = new Set(['.ts', '.tsx']);

function fail(msg: string): never {
  console.error(`❌ [package-graph] ${msg}`);
  process.exit(1);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDaysIso(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface PackageInfo {
  dir: string;
  name: string;
  declared: Set<string>;
}

function discoverPackages(): PackageInfo[] {
  if (!existsSync(PACKAGES_DIR)) {
    fail(`缺少 packages 目录：${PACKAGES_DIR}`);
  }
  const infos: PackageInfo[] = [];
  for (const entry of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgJson = join(PACKAGES_DIR, entry.name, 'package.json');
    if (!existsSync(pkgJson)) continue;
    let parsed: {
      name?: string;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    try {
      parsed = JSON.parse(readFileSync(pkgJson, 'utf-8'));
    } catch (err) {
      fail(`package.json 解析失败（${pkgJson}）：${String(err)}`);
    }
    if (!parsed.name) fail(`package.json 缺少 name（${pkgJson}）`);
    const collect = (obj?: Record<string, string>): Set<string> =>
      new Set(Object.keys(obj ?? {}));
    const all = new Set([
      ...collect(parsed.dependencies),
      ...collect(parsed.peerDependencies),
      ...collect(parsed.optionalDependencies),
      ...collect(parsed.devDependencies),
    ]);
    infos.push({
      dir: entry.name,
      name: parsed.name,
      declared: all,
    });
  }
  return infos.sort((a, b) => a.dir.localeCompare(b.dir));
}

function collectSourceFiles(
  pkg: PackageInfo,
  relFromRoot: (abs: string) => string
): PackageImportFile[] {
  const src = join(PACKAGES_DIR, pkg.dir, 'src');
  if (!existsSync(src)) return [];
  const out: PackageImportFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name === '__tests__') continue;
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) continue;
      const ext = entry.name.slice(entry.name.lastIndexOf('.'));
      if (!SCAN_EXTS.has(ext)) continue;
      out.push({ file: relFromRoot(abs), text: readFileSync(abs, 'utf-8') });
    }
  };
  walk(src);
  return out;
}

function loadBaseline(): PackageGraphBaseline | null {
  if (!existsSync(BASELINE)) return null;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('基线必须是对象');
    }
    return parsed as PackageGraphBaseline;
  } catch (err) {
    fail(`基线解析失败（fail-closed）：${String(err)}`);
  }
}

const args = process.argv.slice(2);
const wantUpdate = args.includes('--update');
const today = todayIso();

const packages = discoverPackages();
if (packages.length === 0)
  fail('未发现任何 packages/*/package.json（fail-closed）');
const byDir = new Map(packages.map((p) => [p.dir, p.name]));
const declared = new Map(packages.map((p) => [p.name, p.declared]));
const relFromRoot = (abs: string): string =>
  abs
    .slice(REPO_ROOT.length + 1)
    .split(sep)
    .join('/');

const files: PackageImportFile[] = [];
for (const pkg of packages) files.push(...collectSourceFiles(pkg, relFromRoot));
const edges = extractPackageImports(files, byDir);
const runtimeCycles = findPackageCycles(edges, 'runtime');
const typeInclusiveCycles = findPackageCycles(edges, 'type-inclusive');

if (wantUpdate) {
  const reasonArg = args.find((a) => a.startsWith('--reason='));
  const reasonIdx = args.indexOf('--reason');
  const reason = (
    reasonArg?.slice('--reason='.length) ??
    (reasonIdx >= 0 ? (args[reasonIdx + 1] ?? '') : '')
  ).trim();
  if (!reason) {
    console.error(
      '❌ `--update` 必须带 `--reason "<理由>"`（写明这些环/未声明依赖为何暂予保留）。'
    );
    process.exit(2);
  }
  const expiresEq = args.find((a) => a.startsWith('--expires='));
  const expiresIdx = args.indexOf('--expires');
  const expiresArg = expiresEq
    ? expiresEq.slice('--expires='.length)
    : expiresIdx >= 0
      ? args[expiresIdx + 1]
      : undefined;
  const expiresAt = expiresArg ?? addDaysIso(90);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
    fail(`--expires 格式必须为 YYYY-MM-DD，收到：${expiresAt}`);
  }

  const existing = loadBaseline();
  const findExisting = (
    entries: PackageGraphBaselineCycleEntry[] | undefined,
    packagesInCycle: string[]
  ): PackageGraphBaselineCycleEntry | undefined => {
    const key = [...packagesInCycle].sort().join('|');
    return (entries ?? []).find(
      (e) => [...e.packages].sort().join('|') === key
    );
  };
  const toEntries = (
    cycles: string[][],
    oldEntries?: PackageGraphBaselineCycleEntry[]
  ): PackageGraphBaselineCycleEntry[] =>
    cycles.map((comp) => {
      const prev = findExisting(oldEntries, comp);
      return {
        packages: [...comp].sort((a, b) => a.localeCompare(b)),
        reason: prev?.reason ?? reason,
        issue: prev?.issue ?? 76,
        expiresAt: prev?.expiresAt ?? expiresAt,
      };
    });

  const undeclared = edges
    .filter((e) => !declared.get(e.from)?.has(e.to))
    .map((e) => `${e.from} -> ${e.to}`)
    .sort();

  const baseline: PackageGraphBaseline = {
    version: 1,
    note: '包级依赖图棘轮基线（issue #76）：runtimeCycles=运行时 SCC，typeInclusiveCycles=含 type-only 边的 SCC；undeclaredDependencies=真实跨包 import 但 package.json 未声明。只拦新增，P1 逐项清零后移除。',
    generatedAt: new Date().toISOString(),
    reason,
    runtimeCycles: toEntries(runtimeCycles, existing?.runtimeCycles),
    typeInclusiveCycles: toEntries(
      typeInclusiveCycles,
      existing?.typeInclusiveCycles
    ),
    undeclaredDependencies: undeclared,
  };
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(
    `✅ 包级依赖图基线已重生成: ${BASELINE}（runtime cycles ${runtimeCycles.length} / type-inclusive ${typeInclusiveCycles.length} / undeclared ${undeclared.length}）`
  );
  process.exit(0);
}

const baseline = loadBaseline();
const report = comparePackageGraph(
  { runtimeCycles, typeInclusiveCycles, edges, declared },
  baseline,
  today
);

console.log('=== 包级依赖图门禁（packages/*）===');
console.log(
  `扫描 ${packages.length} 个包 / ${files.length} 个源文件；包间依赖边 ${edges.length} 条；运行时环 ${runtimeCycles.length} 组；类型包含环 ${typeInclusiveCycles.length} 组；基线未声明依赖 ${baseline?.undeclaredDependencies?.length ?? 0} 条`
);
if (runtimeCycles.length > 0) {
  console.log('运行时环:');
  for (const c of runtimeCycles) console.log(`  - ${c.join(' -> ')}`);
}
if (typeInclusiveCycles.length > 0) {
  console.log('类型包含环:');
  for (const c of typeInclusiveCycles) console.log(`  - ${c.join(' -> ')}`);
}
if (report.hints.length > 0) {
  console.log('提示:');
  for (const h of report.hints) console.log(`  ℹ️ ${h}`);
}
if (report.violations.length > 0) {
  console.error(`❌ 存在 ${report.violations.length} 条违规:`);
  for (const v of report.violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log('✅ 合规（无新增包级环 / 无新增未声明依赖）');
