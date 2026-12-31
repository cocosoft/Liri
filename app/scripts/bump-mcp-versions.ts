#!/usr/bin/env bun
/**
 * P1-1：按 release matrix 规划/执行 MCP 拆分包版本 bump。
 *
 * 用法（仓库根）：
 *   bun app/scripts/bump-mcp-versions.ts --version 0.2.0
 *   bun app/scripts/bump-mcp-versions.ts --version 0.2.0 --repo liri-browser-mcp
 *   bun app/scripts/bump-mcp-versions.ts --version 0.2.0 --write
 *
 * 默认只 dry-run 打印计划；`--write` 同时更新：
 * - contracts/release-matrix.json 中对应条目版本
 * - 各拆分仓库对应 package.json 的 version
 * 不自动 commit/push/tag/release。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const versionArg = arg('--version');
const repoFilter = arg('--repo');
const write = process.argv.includes('--write');

if (!versionArg || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(versionArg)) {
  console.error('usage: --version <semver> [--repo <repo>] [--write]');
  process.exit(2);
}

const repoRoot = resolve(import.meta.dir, '..', '..');
const contractsRoot = resolve(
  arg('--contracts') ?? join(repoRoot, '..', 'liri-mcp-contracts')
);
const reposRoot = resolve(arg('--repos-root') ?? join(repoRoot, '..'));
const matrixPath = join(contractsRoot, 'contracts', 'release-matrix.json');
if (!existsSync(matrixPath)) {
  console.error(`[mcp-version-bump] missing matrix: ${matrixPath}`);
  process.exit(2);
}

interface PackageSpec {
  name: string;
  path: string;
  version: string;
}

const matrix = JSON.parse(readFileSync(matrixPath, 'utf8')) as {
  repos?: Record<string, { packages?: PackageSpec[] }>;
};
const targets: Array<{
  repo: string;
  pkg: PackageSpec;
  file: string;
  current: string;
}> = [];

for (const [repoName, spec] of Object.entries(matrix.repos ?? {})) {
  if (repoFilter && repoName !== repoFilter) continue;
  for (const pkg of spec.packages ?? []) {
    const file = join(reposRoot, repoName, pkg.path);
    if (!existsSync(file)) {
      console.error(`[mcp-version-bump] missing manifest: ${file}`);
      process.exit(1);
    }
    const actual = JSON.parse(readFileSync(file, 'utf8')) as {
      name?: string;
      version?: string;
    };
    if (actual.name !== pkg.name) {
      console.error(
        `[mcp-version-bump] name mismatch for ${repoName}/${pkg.path}: ${actual.name ?? '<none>'} != ${pkg.name}`
      );
      process.exit(1);
    }
    targets.push({
      repo: repoName,
      pkg,
      file,
      current: actual.version ?? '<none>',
    });
  }
}

if (targets.length === 0) {
  console.error('[mcp-version-bump] no matching packages');
  process.exit(1);
}

for (const target of targets) {
  console.log(
    `[mcp-version-bump] ${target.repo} ${target.pkg.name}: ${target.current} -> ${versionArg}`
  );
}

if (write) {
  for (const target of targets) {
    const manifest = JSON.parse(readFileSync(target.file, 'utf8')) as Record<
      string,
      unknown
    >;
    manifest['version'] = versionArg;
    writeFileSync(target.file, `${JSON.stringify(manifest, null, 2)}\n`);
    target.pkg.version = versionArg!;
  }
  writeFileSync(matrixPath, `${JSON.stringify(matrix, null, 2)}\n`);
  console.log(
    `[mcp-version-bump] wrote ${targets.length} package manifest(s) + release-matrix.json`
  );
} else {
  console.log(
    '[mcp-version-bump] dry-run; pass --write to apply (then review/commit each repo)'
  );
}
