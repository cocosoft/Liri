#!/usr/bin/env bun
/**
 * #2759：MCP 跨仓 shared-* 副本与主仓 shared/ hash 一致性门禁。
 *
 * 用法（在 Liri 仓库根目录执行）：
 *   bun app/scripts/verify-mcp-shared-hashes.ts \
 *     --root .cross-repos --shared shared
 *
 * 扫描 --root 下各 MCP 仓库中名为 shared 或 shared-* 的目录（排除 node_modules/dist），
 * 对每个文件计算 sha256 并与主仓 shared/ 同名相对路径比对；缺失或内容不一致即失败。
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

function argValue(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

const repoRoot = resolve(import.meta.dir, '..', '..');
const crossRoot = resolve(repoRoot, argValue('--root', '.cross-repos'));
const sharedRoot = resolve(repoRoot, argValue('--shared', 'shared'));

if (!existsSync(sharedRoot)) {
  console.error(`[mcp-shared-hash] 缺少主仓 shared 目录: ${sharedRoot}`);
  process.exit(2);
}
if (!existsSync(crossRoot)) {
  console.log(`[mcp-shared-hash] 未找到跨仓检出目录 ${crossRoot}，跳过`);
  process.exit(0);
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'build', '.turbo']);

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...walkFiles(join(dir, entry.name)));
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

interface Finding {
  repo: string;
  file: string;
  reason: 'missing_in_shared' | 'mismatch';
  expected?: string;
  actual?: string;
}

const findings: Finding[] = [];
let checkedFiles = 0;
let sharedDirs = 0;

for (const repoEntry of readdirSync(crossRoot, { withFileTypes: true })) {
  if (!repoEntry.isDirectory()) continue;
  const repoDir = join(crossRoot, repoEntry.name);
  const rootEntries = readdirSync(repoDir, { withFileTypes: true }).filter(
    (e) =>
      e.isDirectory() &&
      (e.name === 'shared' || e.name.startsWith('shared-'))
  );
  for (const sharedEntry of rootEntries) {
    sharedDirs += 1;
    const copyRoot = join(repoDir, sharedEntry.name);
    for (const file of walkFiles(copyRoot)) {
      const rel = relative(copyRoot, file).replace(/\\/g, '/');
      const mainFile = join(sharedRoot, rel);
      checkedFiles += 1;
      if (!existsSync(mainFile)) {
        findings.push({ repo: repoEntry.name, file: rel, reason: 'missing_in_shared' });
        continue;
      }
      const expected = sha256(mainFile);
      const actual = sha256(file);
      if (expected !== actual) {
        findings.push({
          repo: repoEntry.name,
          file: rel,
          reason: 'mismatch',
          expected,
          actual,
        });
      }
    }
  }
}

if (findings.length > 0) {
  console.error(
    `[mcp-shared-hash] shared-* 副本与主仓 shared/ 不一致（${findings.length} 处，扫描 ${sharedDirs} 个 shared 目录 / ${checkedFiles} 个文件）：`
  );
  for (const f of findings) {
    console.error(
      `  - ${f.repo}/${f.file}: ${f.reason}` +
        (f.reason === 'mismatch'
          ? ` (expected ${f.expected?.slice(0, 12)} actual ${f.actual?.slice(0, 12)})`
          : '')
    );
  }
  process.exit(1);
}

console.log(
  `[mcp-shared-hash] 通过：已校验 ${sharedDirs} 个 shared-* 目录 / ${checkedFiles} 个文件与主仓 shared/ 一致`
);
