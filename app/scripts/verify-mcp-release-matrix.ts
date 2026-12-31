#!/usr/bin/env bun
/**
 * P1-1：校验 MCP 拆分仓库 package version 与 contracts/release-matrix.json 一致。
 *
 * 用法（仓库根）：
 *   bun app/scripts/verify-mcp-release-matrix.ts \
 *     --contracts ../liri-mcp-contracts --repos ..
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const repoRoot = resolve(import.meta.dir, '..', '..');
const contractsRoot = resolve(
  arg('--contracts') ?? join(repoRoot, '..', 'liri-mcp-contracts')
);
const reposRoot = resolve(arg('--repos') ?? join(repoRoot, '..'));
const matrixPath = join(contractsRoot, 'contracts', 'release-matrix.json');

if (!existsSync(matrixPath)) {
  console.error(`[mcp-release-matrix] missing matrix: ${matrixPath}`);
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

const errors: string[] = [];
let checked = 0;
for (const [repoName, spec] of Object.entries(matrix.repos ?? {})) {
  const repoDir = join(reposRoot, repoName);
  if (!existsSync(repoDir)) {
    errors.push(`${repoName}: checkout missing at ${repoDir}`);
    continue;
  }
  for (const pkg of spec.packages ?? []) {
    const pkgPath = join(repoDir, pkg.path);
    if (!existsSync(pkgPath)) {
      errors.push(`${repoName}: package manifest missing (${pkg.path})`);
      continue;
    }
    let actual: { name?: string; version?: string };
    try {
      actual = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
    } catch (error) {
      errors.push(`${repoName}/${pkg.path}: invalid JSON (${String(error)})`);
      continue;
    }
    checked += 1;
    if (actual.version !== pkg.version) {
      errors.push(
        `${repoName}/${pkg.path}: version ${actual.version ?? '<missing>'} != matrix ${pkg.version}`
      );
    }
    if (actual.name !== pkg.name) {
      errors.push(
        `${repoName}/${pkg.path}: name ${actual.name ?? '<missing>'} != matrix ${pkg.name}`
      );
    }
  }
}

if (errors.length > 0) {
  console.error('[mcp-release-matrix] drift detected:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.info(`[mcp-release-matrix] ok (${checked} package manifests match)`);
