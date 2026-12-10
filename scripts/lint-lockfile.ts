/**
 * lint-lockfile — 锁文件与 workspace 同步检查（2026-12-10）
 *
 * 背景（真实事故）：`packages/hooks` / `packages/tasks` / `packages/agent` 新增后未重建根
 * `bun.lock`（上次更新在更早的提交）。CI 所有 workflow 的共享步骤 `Setup Bun (cache + install)`
 * 执行 `bun install --frozen-lockfile` 时报 `lockfile had changes, but lockfile is frozen`
 * ⇒ CI Test / Kernel CI / Doc Gate / Deploy Docker 全部在第一步变红，看起来像"各领域门禁同时坏"。
 *
 * 判据：根目录与 `app/` 两处的 `bun install --frozen-lockfile --dry-run` 必须成功。
 * - `--dry-run` 只校验锁文件，不写盘、不安装；
 * - 与 CI 干净环境同口径，避免"本地有 node_modules 所以一直是绿的"。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '..');
const targets = [repoRoot, join(repoRoot, 'app')];

// 锁文件本身缺失也必须判红（fail-closed）：否则 `targets` 变空会打印
// "0 处校验通过" 并以 0 退出，门禁在"锁文件被误删"这一最坏形态下失效。
const missing = targets.filter((dir) => !existsSync(join(dir, 'bun.lock')));
if (missing.length > 0) {
  for (const dir of missing) {
    console.error(`❌ 缺少锁文件：${join(dir, 'bun.lock')}`);
  }
  console.error(
    '   处置：在对应目录执行 `bun install` 生成/恢复 bun.lock 并提交。'
  );
  process.exit(1);
}

let failed = false;
for (const cwd of targets) {
  const result = spawnSync(
    process.execPath,
    ['install', '--frozen-lockfile', '--dry-run'],
    { cwd, encoding: 'utf8' }
  );
  if (result.status === 0) {
    console.log(`✅ 锁文件一致：${cwd}`);
    continue;
  }
  failed = true;
  console.error(`❌ 锁文件与 package.json / workspace 不同步：${cwd}`);
  const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
  if (detail) console.error(detail.slice(0, 2000));
  console.error(
    '   处置：在该目录执行 `bun install` 更新 bun.lock，并与 package.json / 新 workspace 一起提交。'
  );
}

if (failed) process.exit(1);
console.log(`✅ [lockfile] ${targets.length} 处冻结安装校验通过`);
