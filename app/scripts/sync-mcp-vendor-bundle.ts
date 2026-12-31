#!/usr/bin/env bun
/**
 * P1-1：把 Liri 依赖 bundle 的 tarball 同步到消费仓库 vendor/（或仅检查漂移）。
 *
 * 用法（仓库根）：
 *   bun app/scripts/sync-mcp-vendor-bundle.ts --bundle release/mcp-deps --repos-root ..
 *   bun app/scripts/sync-mcp-vendor-bundle.ts --bundle release/mcp-deps --repos-root .. --write
 *
 * 默认 `--check`：发现 vendor 与 bundle hash 不一致时退出 1；
 * `--write`：复制新 tarball、更新 vendor/manifest.json（仍需人工/CI commit）。
 * 只更新已存在于消费仓 manifest 的条目，不擅自新增依赖。
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const repoRoot = resolve(import.meta.dir, '..', '..');
const bundleDir = resolve(repoRoot, arg('--bundle') ?? 'release/mcp-deps');
const reposRoot = resolve(repoRoot, arg('--repos-root') ?? '..');
const write = process.argv.includes('--write');

const bundleManifestPath = join(bundleDir, 'manifest.json');
if (!existsSync(bundleManifestPath)) {
  console.error(`[mcp-vendor-sync] missing bundle manifest: ${bundleManifestPath}`);
  console.error('  run: cd app && bun run scripts/build-mcp-deps-bundle.ts');
  process.exit(2);
}

const bundle = JSON.parse(readFileSync(bundleManifestPath, 'utf8')) as {
  packages?: Record<string, { file?: string; sha256?: string }>;
};

const canonical = new Map<string, { file: string; sha256: string }>();
for (const entry of Object.values(bundle.packages ?? {})) {
  if (!entry.file || !entry.sha256) continue;
  const short = entry.file.startsWith('openliri-')
    ? entry.file.slice('openliri-'.length).replace(/-0\.\d+\.\d+\.tgz$/, '.tgz')
    : entry.file.replace(/-\d+\.\d+\.\d+\.tgz$/, '.tgz');
  canonical.set(short, { file: entry.file, sha256: entry.sha256 });
}

const findings: string[] = [];
let changedRepos = 0;

for (const repoName of readdirSync(reposRoot)) {
  if (!repoName.startsWith('liri-')) continue;
  const repoDir = join(reposRoot, repoName);
  const manifestPath = join(repoDir, 'vendor', 'manifest.json');
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    packages?: Record<string, { file?: string; sha256?: string }>;
  };
  const packages = manifest.packages ?? {};
  let repoChanged = false;
  for (const [name, entry] of Object.entries(packages)) {
    if (!entry.file) continue;
    const expected = canonical.get(entry.file);
    if (!expected) continue;
    const vendorFile = join(repoDir, 'vendor', entry.file);
    const actualHash = existsSync(vendorFile)
      ? createHash('sha256').update(readFileSync(vendorFile)).digest('hex')
      : null;
    if (actualHash === expected.sha256 && entry.sha256 === expected.sha256) {
      continue;
    }
    if (!write) {
      findings.push(`${repoName}: ${entry.file} drift (manifest=${entry.sha256 ?? 'none'} bundle=${expected.sha256})`);
      continue;
    }
    const source = join(bundleDir, expected.file);
    if (!existsSync(source)) {
      findings.push(`${repoName}: missing bundle tarball ${expected.file}`);
      continue;
    }
    copyFileSync(source, vendorFile);
    entry.sha256 = expected.sha256;
    repoChanged = true;
  }
  if (repoChanged) {
    writeFileSync(
      manifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`
    );
    changedRepos += 1;
    console.log(`[mcp-vendor-sync] updated ${repoName} vendor manifest`);
  }
}

if (findings.length > 0) {
  console.error('[mcp-vendor-sync] drift detected:');
  for (const finding of findings) console.error(`  - ${finding}`);
  if (!write) {
    console.error(
      '  fix: bun app/scripts/sync-mcp-vendor-bundle.ts --bundle release/mcp-deps --repos-root .. --write'
    );
  }
  process.exit(1);
}
if (write) {
  console.log(
    `[mcp-vendor-sync] ok: ${changedRepos} repo(s) updated (review + commit each repo)`
  );
} else {
  console.log(
    `[mcp-vendor-sync] ok: checked ${canonical.size} canonical tarball mapping(s)`
  );
}
