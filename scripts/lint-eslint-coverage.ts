#!/usr/bin/env bun
/**
 * lint-eslint-coverage.ts — 45 个物理包的 ESLint 覆盖元门禁（P0-4 / issue #78）
 *
 * 背景：`lint:packages` 是手工枚举，曾漏掉 `infra`/`service`/`kernel` 三个核心包；
 * 45 个包各自维护一份 `eslint.<pkg>.config.js` 与聚合配置。
 *
 * 判据：
 *   1. 每个 `packages/*` 必须有 `app/eslint.<pkg>.config.js` 且被
 *      `app/eslint.packages.config.js` 引用；
 *   2. 每个包必须属于「`lint:packages` 严格集合（0 error 阻断）」或「legacy 基线」之一；
 *   3. legacy 包用 ESLint JSON 结果与基线做按规则计数棘轮：只降不升，基线过期 fail-closed。
 *
 * 基线：`.trae/architecture/eslint-legacy-baseline.json`
 * 收编：`bun run ../scripts/lint-eslint-coverage.ts --update --reason "<理由>" [--expires=YYYY-MM-DD]`
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  analyzeEslintCoverage,
  compareLegacyFindings,
  packageDirFromResultPath,
  type EslintLegacyBaseline,
  type EslintLegacyPackageEntry,
} from './lib/eslintCoverageCore';

const REPO_ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : resolve(import.meta.dir, '..');
const APP_DIR = join(REPO_ROOT, 'app');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const BASELINE_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'eslint-legacy-baseline.json'
);

function fail(msg: string): never {
  console.error(`❌ [eslint-coverage] ${msg}`);
  process.exit(1);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function defaultExpiry(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 90);
  return d.toISOString().slice(0, 10);
}

function discoverPackages(): string[] {
  if (!existsSync(PACKAGES_DIR)) fail(`缺少 packages 目录：${PACKAGES_DIR}`);
  return readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        existsSync(join(PACKAGES_DIR, e.name, 'package.json'))
    )
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

function loadBaseline(): EslintLegacyBaseline | null {
  if (!existsSync(BASELINE_PATH)) return null;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.packages !== 'object'
    ) {
      throw new Error('缺少 packages 对象');
    }
    return parsed as EslintLegacyBaseline;
  } catch (err) {
    fail(`ESLint legacy 基线解析失败（fail-closed）：${String(err)}`);
  }
}

function runEslint(
  packageDirs: string[]
): Record<string, EslintLegacyPackageEntry> {
  const out: Record<string, EslintLegacyPackageEntry> = {};
  for (const dir of packageDirs) {
    out[dir] = { errors: 0, warnings: 0, rules: {} };
  }
  if (packageDirs.length === 0) return out;

  const eslintBin = join(APP_DIR, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (!existsSync(eslintBin)) fail(`缺少 ESLint：${eslintBin}`);
  const args = [
    eslintBin,
    '--config',
    'app/eslint.packages.config.js',
    ...packageDirs.map((d) => `packages/${d}/src`),
    '--ext',
    '.ts',
    '--format',
    'json',
  ];
  const res = spawnSync('node', args, {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (res.error) fail(`运行 ESLint 失败：${String(res.error)}`);
  if (res.status !== 0 && res.status !== 1) {
    fail(
      `ESLint 异常退出（${res.status}）：${(res.stderr ?? '').slice(0, 500)}`
    );
  }
  let results: Array<{
    filePath: string;
    messages: Array<{ severity?: number; ruleId?: string | null }>;
  }>;
  try {
    results = JSON.parse(res.stdout ?? '[]');
  } catch (err) {
    fail(`ESLint JSON 输出解析失败：${String(err)}`);
  }

  for (const result of results) {
    const dir = packageDirFromResultPath(REPO_ROOT, result.filePath);
    if (!dir) continue;
    const entry = out[dir];
    if (!entry) continue;
    for (const msg of result.messages) {
      const key = msg.ruleId ?? '(fatal)';
      if (!entry.rules[key]) entry.rules[key] = { errors: 0, warnings: 0 };
      if (msg.severity === 2) {
        entry.errors += 1;
        entry.rules[key]!.errors += 1;
      } else {
        entry.warnings += 1;
        entry.rules[key]!.warnings += 1;
      }
    }
  }
  // 同时输出按规则排序，保证基线稳定可 diff
  for (const entry of Object.values(out)) {
    entry.rules = Object.fromEntries(
      Object.entries(entry.rules).sort(([a], [b]) => a.localeCompare(b))
    );
  }
  return out;
}

const cliArgs = process.argv.slice(2);
const wantUpdate = cliArgs.includes('--update');
const appPkg = JSON.parse(
  readFileSync(join(APP_DIR, 'package.json'), 'utf-8')
) as {
  scripts?: Record<string, string>;
};
const scripts = appPkg.scripts ?? {};
const lintPackagesScript = scripts['lint:packages'] ?? '';
if (!lintPackagesScript) fail('app/package.json 缺少 scripts.lint:packages');

const packages = discoverPackages();
if (packages.length === 0) fail('packages/ 下未发现任何有效包（fail-closed）');
const configFiles = new Set(
  readdirSync(APP_DIR).filter((f) => /^eslint\..+\.config\.js$/.test(f))
);
const aggregatePath = join(APP_DIR, 'eslint.packages.config.js');
if (!existsSync(aggregatePath)) fail(`缺少 ${aggregatePath}`);
const aggregateConfigText = readFileSync(aggregatePath, 'utf-8');

if (wantUpdate) {
  const reasonArg = cliArgs.find((a) => a.startsWith('--reason='));
  const reasonIdx = cliArgs.indexOf('--reason');
  const reason = (
    reasonArg?.slice('--reason='.length) ??
    (reasonIdx >= 0 ? (cliArgs[reasonIdx + 1] ?? '') : '')
  ).trim();
  if (!reason) {
    console.error('❌ `--update` 必须带 `--reason "<理由>"`');
    process.exit(2);
  }
  const expiresEq = cliArgs.find((a) => a.startsWith('--expires='));
  const expiresIdx = cliArgs.indexOf('--expires');
  const expiresArg = expiresEq
    ? expiresEq.slice('--expires='.length)
    : expiresIdx >= 0
      ? cliArgs[expiresIdx + 1]
      : undefined;
  const expiresAt = expiresArg ?? defaultExpiry();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
    fail(`--expires 格式必须为 YYYY-MM-DD，收到：${expiresAt}`);
  }
  const legacyDirs = packages.filter(
    (p) => !lintPackagesScript.includes(`packages/${p}/src`)
  );
  const findings = runEslint(legacyDirs);
  const totalErrors = Object.values(findings).reduce((s, e) => s + e.errors, 0);
  const totalWarnings = Object.values(findings).reduce(
    (s, e) => s + e.warnings,
    0
  );
  const baseline: EslintLegacyBaseline = {
    version: 1,
    note: 'ESLint legacy 包存量基线（issue #78）：strict 集合由 lint:packages 覆盖；legacy 包按规则 error/warning 计数只降不升，基线带到期日。',
    generatedAt: new Date().toISOString(),
    reason,
    expiresAt,
    packages: findings,
  };
  mkdirSync(join(REPO_ROOT, '.trae', 'architecture'), { recursive: true });
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(
    `✅ ESLint legacy 基线已生成: ${BASELINE_PATH}（${legacyDirs.length} 包：${legacyDirs.join(', ')}；errors ${totalErrors} / warnings ${totalWarnings}，到期 ${expiresAt}）`
  );
  process.exit(0);
}

const today = todayIso();
const baseline = loadBaseline();
const coverage = analyzeEslintCoverage({
  packages,
  configFiles,
  aggregateConfigText,
  lintPackagesScript,
  legacyBaseline: baseline,
  today,
});

const violations = [...coverage.violations];
const hints = [...coverage.hints];

if (baseline) {
  const legacyDirs = Object.keys(baseline.packages);
  if (legacyDirs.length > 0) {
    const findings = runEslint(legacyDirs);
    const cmp = compareLegacyFindings(findings, baseline, today);
    violations.push(...cmp.violations);
    hints.push(...cmp.hints);
  }
}

console.log(`=== ESLint 包覆盖元门禁（${packages.length} packages）===`);
console.log(
  `包总数 ${packages.length}：strict ${coverage.strictPackages.length} / legacy ${coverage.legacyPackages.length} / 未覆盖 ${packages.length - coverage.strictPackages.length - coverage.legacyPackages.length}`
);
if (hints.length > 0) {
  console.log('提示:');
  for (const h of hints) console.log(`  ℹ️ ${h}`);
}
if (violations.length > 0) {
  console.error(`❌ 存在 ${violations.length} 条违规:`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(
  `✅ 合规（${packages.length}/${packages.length} ESLint 覆盖，legacy 存量未增长）`
);
