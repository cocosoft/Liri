#!/usr/bin/env bun
/**
 * `lint:env-access` —— 直接 `process.env` 读取棘轮门禁（CFG-0 / CFG-6，2027-01-02）。
 *
 * 用法：
 *   bun run ../scripts/lint-env-access.ts（CI / 本地检查）
 *   bun run ../scripts/lint-env-access.ts --update --reason "<理由>"（重生成基线，必须带理由）
 *
 * 判据：解析源根（app/src + packages/*\/src）生产源码中直接 `process.env`/`process['env']`
 * 读取，按「文件 → 处数」与 `.trae/architecture/env-access-baseline.json` 比较：
 * - 新文件/增量 ⇒ exit 1（阻断）；基线缩减 ⇒ 提示下调；
 * - allowlist 仅结构性基础设施（路径/配置/开关适配器/入口装配/插件宿主）；
 * - 基线缺失/损坏/未分类 ⇒ fail-closed exit 1；
 * - `--update` 缺 `--reason` ⇒ exit 2。
 *
 * 测试可注入 `ENV_ACCESS_REPO_ROOT` / `ENV_ACCESS_BASELINE`。
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_ENV_ACCESS_ALLOWLIST,
  buildEnvAccessBaseline,
  collectConfigManagerEnvLiteralKeys,
  countEnvAccessesPerFile,
  evaluateEnvAccess,
  findDeadLegacyFlagReferences,
  type EnvAccessBaseline,
  type ScannedSourceFile,
} from './envAccessCore';
import { resolveSourceRootPaths } from './lib/sourceRoots';
import { RUNTIME_CONFIG_DEFINITIONS } from '../packages/infra/src/config/runtimeConfigRegistry';

const repoRoot = process.env.ENV_ACCESS_REPO_ROOT
  ? resolve(process.env.ENV_ACCESS_REPO_ROOT)
  : resolve(import.meta.dir, '..');
const BASELINE = process.env.ENV_ACCESS_BASELINE
  ? resolve(process.env.ENV_ACCESS_BASELINE)
  : resolve(repoRoot, '.trae/architecture/env-access-baseline.json');

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '__tests__',
  'tests',
  '.git',
]);
const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx']);

function collectFiles(): ScannedSourceFile[] {
  const files: ScannedSourceFile[] = [];
  const stack = resolveSourceRootPaths(repoRoot).filter((dir) =>
    existsSync(dir)
  );
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      const dot = entry.name.lastIndexOf('.');
      if (dot === -1) continue;
      const ext = entry.name.slice(dot);
      if (!EXTS.has(ext)) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      if (/\.(test|spec)\./.test(entry.name)) continue;
      const file = relative(repoRoot, abs).split(sep).join('/');
      files.push({ file, text: readFileSync(abs, 'utf8') });
    }
  }
  return files;
}

function readArg(flag: string): string | undefined {
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return undefined;
}

const scannedFiles = collectFiles();
const currentCounts = countEnvAccessesPerFile(scannedFiles);
const currentConfigKeys = collectConfigManagerEnvLiteralKeys(scannedFiles);
const registeredEnvVars = new Set(
  RUNTIME_CONFIG_DEFINITIONS.map((def) => def.envVar)
);
const deadLegacyRefs = findDeadLegacyFlagReferences(scannedFiles);
if (deadLegacyRefs.length > 0) {
  console.error(
    `❌ 发现 ${deadLegacyRefs.length} 处已删除死别名（CFG-3）在运行时代码重新出现:`
  );
  for (const hit of deadLegacyRefs) {
    console.error(`  - ${hit.file}: ${hit.token}`);
  }
  console.error(
    '处置：永久删除（PERMISSION_CHECKS / BASH_APPROVED_REVALIDATE / FEATURE_SANDBOX 等死别名不得恢复或新增）。'
  );
  process.exit(1);
}

if (process.argv.includes('--update')) {
  const reason = (readArg('--reason') ?? '').trim();
  if (!reason) {
    console.error('❌ --update 必须带 --reason "<理由>"（防随手刷新基线）');
    process.exit(2);
  }
  const baseline = buildEnvAccessBaseline(
    currentCounts,
    DEFAULT_ENV_ACCESS_ALLOWLIST,
    reason,
    currentConfigKeys
  );
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  const categories: Record<string, number> = {};
  for (const item of Object.values(baseline.inventory)) {
    categories[item.category] = (categories[item.category] ?? 0) + 1;
  }
  console.log(`✅ env-access 基线已重生成: ${BASELINE}`);
  console.log(
    `   文件 ${Object.keys(baseline.files).length} / 直接读取 ${Object.values(
      baseline.files
    ).reduce((a, b) => a + b, 0)} 处；字面量配置 key ${
      Object.keys(baseline.configManagerEnvKeys).length
    } 个；分类 ${JSON.stringify(categories)}`
  );
  console.log(`   理由: ${reason}`);
  process.exit(0);
}

console.log('=== 直接 process.env 读取棘轮门禁（CFG-6） ===');
if (!existsSync(BASELINE)) {
  console.error(
    `❌ 基线不存在: ${BASELINE}（首次生成：--update --reason "<理由>"）`
  );
  process.exit(1);
}
let baseline: EnvAccessBaseline;
try {
  baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as EnvAccessBaseline;
} catch (err) {
  console.error(`基线 JSON 解析失败: ${String(err)}`);
  process.exit(1);
}
if (baseline.version !== 1) {
  console.error(`基线版本不受支持: ${String(baseline.version)}`);
  process.exit(1);
}

const { violations, shrinkable, allowlisted } = evaluateEnvAccess(
  currentCounts,
  baseline,
  registeredEnvVars,
  currentConfigKeys
);

const currentTotal = Object.values(currentCounts).reduce((a, b) => a + b, 0);
const baselineTotal = Object.values(baseline.files ?? {}).reduce(
  (a, b) => a + b,
  0
);
console.log(
  `当前直接读取 ${currentTotal} 处 / ${Object.keys(currentCounts).length} 文件；基线 ${baselineTotal} 处 / ${
    Object.keys(baseline.files ?? {}).length
  } 文件；allowlist 命中 ${allowlisted.length} 文件；configManager.env 字面量 key ${
    Object.keys(currentConfigKeys).length
  } 个（注册表 ${registeredEnvVars.size} 个 envVar）`
);

if (shrinkable.length > 0) {
  console.log(
    `ℹ️ 基线中 ${shrinkable.length} 个文件读取数已下降（可 --update --reason 下调锁定）`
  );
}

if (violations.length > 0) {
  console.error(`❌ 发现 ${violations.length} 项 env 读取违规:`);
  for (const v of violations) console.error(`  - ${v}`);
  console.error(
    '处置：改用 @openliri/infra/config 的 getRuntimeConfig（先登记 key）；'
  );
  console.error(
    '确属结构性基础设施 ⇒ 评估后加入 scripts/envAccessCore.ts allowlist（带 reason）；'
  );
  console.error(
    '存量合法读取变化 ⇒ 评估后以 --update --reason 重生成基线（禁止无理由刷新）。'
  );
  process.exit(1);
}
console.log('✅ 无未报备新增直接 process.env 读取（棘轮维持）');
