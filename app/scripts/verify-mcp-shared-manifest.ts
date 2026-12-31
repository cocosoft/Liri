#!/usr/bin/env bun
/**
 * P1-1：校验/生成 liri-mcp-contracts/contracts/shared-files.sha256.json。
 *
 * 用法（仓库根）：
 *   bun app/scripts/verify-mcp-shared-manifest.ts --contracts <path-to-liri-mcp-contracts>
 *   bun app/scripts/verify-mcp-shared-manifest.ts --contracts <path> --write
 *
 * 默认只校验：Liri `shared/**` 与 contracts 清单不一致 ⇒ 退出码 1。
 * `--write` 会重写 contracts 清单（由人工/自动 PR 流程提交）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const repoRoot = resolve(import.meta.dir, '..', '..');
const sharedRoot = join(repoRoot, 'shared');
const contractsRoot = resolve(
  arg('--contracts') ?? join(repoRoot, '..', 'liri-mcp-contracts')
);
const manifestPath = join(contractsRoot, 'contracts', 'shared-files.sha256.json');
const write = process.argv.includes('--write');

function walk(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const files: Record<string, string> = {};
for (const kindEntry of readdirSync(sharedRoot, { withFileTypes: true })) {
  if (!kindEntry.isDirectory()) continue;
  const kind = kindEntry.name;
  const kindDir = join(sharedRoot, kind);
  for (const file of walk(kindDir)) {
    const rel = file
      .slice(kindDir.length + 1)
      .replace(/\\/gu, '/');
    files[`${kind}/${rel}`] = createHash('sha256')
      .update(readFileSync(file))
      .digest('hex');
  }
}

const sortedFiles = Object.fromEntries(
  Object.entries(files).sort(([a], [b]) => a.localeCompare(b))
);

if (write) {
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ version: 1, files: sortedFiles }, null, 2)}\n`
  );
  process.stdout.write(
    `[mcp-shared-manifest] wrote ${Object.keys(sortedFiles).length} entries -> ${manifestPath}\n`
  );
  process.exit(0);
}

if (!existsSync(manifestPath)) {
  console.error(`[mcp-shared-manifest] missing manifest: ${manifestPath}`);
  process.exit(2);
}

const existing = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
  files?: Record<string, string>;
};
const expected = existing.files ?? {};
const missing = Object.keys(sortedFiles).filter((key) => !(key in expected));
const extra = Object.keys(expected).filter((key) => !(key in sortedFiles));
const changed = Object.keys(sortedFiles).filter(
  (key) => key in expected && expected[key] !== sortedFiles[key]
);

if (missing.length || extra.length || changed.length) {
  console.error('[mcp-shared-manifest] drift detected');
  if (missing.length) console.error(`  missing: ${missing.join(', ')}`);
  if (extra.length) console.error(`  extra: ${extra.join(', ')}`);
  if (changed.length) console.error(`  changed: ${changed.join(', ')}`);
  console.error(
    '  fix: bun app/scripts/verify-mcp-shared-manifest.ts --contracts <liri-mcp-contracts> --write'
  );
  process.exit(1);
}
process.stdout.write(
  `[mcp-shared-manifest] ok (${Object.keys(sortedFiles).length} files)\n`
);
