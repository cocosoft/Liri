#!/usr/bin/env bun
/**
 * T2：构建 MCP Server 跨仓库依赖 tarball bundle。
 *
 * 从 packages/* 收集三个 MCP Server + mcp-http 的传递 @openliri 依赖，
 * 重写内部 file: 依赖为版本号后 npm pack，并附带 vendor/xlsx。
 *
 * 用法：bun run scripts/build-mcp-deps-bundle.ts [--out release/mcp-deps] [--version 0.1.0]
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const APP_DIR = resolve(import.meta.dir, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

interface PackageJson {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  [key: string]: unknown;
}

function argValue(flag: string, fallback: string): string {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1]
    ? process.argv[index + 1]!
    : fallback;
}

const outDir = resolve(REPO_ROOT, argValue('--out', 'release/mcp-deps'));
const version = argValue('--version', '0.1.0');

const packagesRoot = join(REPO_ROOT, 'packages');
const byName = new Map<string, { dir: string; pkg: PackageJson }>();
for (const name of readdirSync(packagesRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)) {
  const dir = join(packagesRoot, name);
  const packagePath = join(dir, 'package.json');
  if (!existsSync(packagePath)) continue;
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as PackageJson;
  byName.set(pkg.name, { dir, pkg });
}

const requiredRoots = [
  '@openliri/office',
  '@openliri/office-doc',
  '@openliri/tool-office',
  '@openliri/tool-media',
  '@openliri/infra',
  '@openliri/tool-browser',
];
const included = new Map<string, PackageJson>();
const queue = [...requiredRoots];
const vendorFiles = new Map<string, string>();

function rewriteDependencies(
  deps: Record<string, string> | undefined,
  sourceDir: string
): Record<string, string> | undefined {
  if (!deps) return undefined;
  const next: Record<string, string> = {};
  for (const [name, spec] of Object.entries(deps)) {
    if (name.startsWith('@openliri/')) {
      if (!byName.has(name)) {
        throw new Error(`Missing workspace package dependency: ${name}`);
      }
      next[name] = version;
      if (!included.has(name)) queue.push(name);
      continue;
    }
    if (spec.startsWith('file:')) {
      if (name !== 'xlsx') {
        throw new Error(`Unsupported vendored dependency: ${name}=${spec}`);
      }
      const match = spec.match(/xlsx-([0-9.]+)\.tgz$/u);
      if (!match) throw new Error(`Cannot infer xlsx version from ${spec}`);
      next[name] = match[1]!;
      const vendorPath = resolve(sourceDir, spec.slice('file:'.length));
      if (!existsSync(vendorPath)) {
        throw new Error(`Missing vendor tarball: ${vendorPath}`);
      }
      vendorFiles.set(name, vendorPath);
      continue;
    }
    next[name] = spec;
  }
  return next;
}

while (queue.length > 0) {
  const name = queue.shift()!;
  if (included.has(name)) continue;
  const found = byName.get(name);
  if (!found) throw new Error(`Workspace package not found: ${name}`);
  const pkg: PackageJson = {
    ...found.pkg,
    version,
    dependencies: rewriteDependencies(found.pkg.dependencies, found.dir),
    optionalDependencies: rewriteDependencies(
      found.pkg.optionalDependencies,
      found.dir
    ),
    peerDependencies: rewriteDependencies(
      found.pkg.peerDependencies,
      found.dir
    ),
  };
  delete pkg.private;
  const exportsField = pkg['exports'];
  if (
    name !== '@openliri/kernel' &&
    exportsField &&
    typeof exportsField === 'object' &&
    !Array.isArray(exportsField) &&
    !('./*' in (exportsField as Record<string, unknown>))
  ) {
    (exportsField as Record<string, unknown>)['./*'] = {
      types: './src/*.ts',
      import: './src/*.ts',
    };
  }
  included.set(name, pkg);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const stageRoot = join(outDir, '.stage');
mkdirSync(stageRoot, { recursive: true });

const manifest: {
  version: string;
  packages: Record<string, { file: string; sha256: string }>;
  vendor: Record<string, { file: string; sha256: string }>;
} = { version, packages: {}, vendor: {} };

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

for (const [name, pkg] of [...included.entries()].sort(([a], [b]) =>
  a.localeCompare(b)
)) {
  const source = byName.get(name)!.dir;
  const stage = join(stageRoot, name.replace(/^@/u, '').replace(/\//gu, '-'));
  const usesDist = JSON.stringify(pkg['exports'] ?? {}).includes('dist/');
  if (usesDist && existsSync(join(source, 'package.json'))) {
    const sourcePkg = byName.get(name)!.pkg as {
      scripts?: Record<string, string>;
    };
    if (sourcePkg.scripts?.build) {
      execFileSync('bun', ['run', 'build'], {
        cwd: source,
        stdio: 'pipe',
      });
    }
  }
  cpSync(source, stage, {
    recursive: true,
    filter: (src) =>
      !/(?:^|[\\/])(?:node_modules|\.git)(?:[\\/]|$)/u.test(src) &&
      (usesDist ||
        !/(?:^|[\\/])dist(?:[\\/]|$)/u.test(src)),
  });
  writeFileSync(
    join(stage, 'package.json'),
    `${JSON.stringify(pkg, null, 2)}\n`,
    'utf8'
  );
  execFileSync('npm', ['pack', '--pack-destination', outDir], {
    cwd: stage,
    stdio: 'pipe',
  });
  const file = `${name
    .replace(/^@/u, '')
    .replace(/\//gu, '-')}-${version}.tgz`;
  manifest.packages[name] = { file, sha256: sha256(join(outDir, file)) };
}

for (const [name, vendorPath] of vendorFiles) {
  const file = `xlsx-${packageVersionOf(name)}.tgz`;
  cpSync(vendorPath, join(outDir, file));
  manifest.vendor[name] = { file, sha256: sha256(join(outDir, file)) };
}

function packageVersionOf(name: string): string {
  const pkg = byName.get('@openliri/tool-office')?.pkg;
  const spec = pkg?.dependencies?.[name] ?? '';
  const match = spec.match(/xlsx-([0-9.]+)\.tgz$/u);
  return match?.[1] ?? '0.20.2';
}

rmSync(stageRoot, { recursive: true, force: true });
writeFileSync(
  join(outDir, 'manifest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
  'utf8'
);
process.stdout.write(
  `[mcp-deps] built ${Object.keys(manifest.packages).length} packages + ${
    Object.keys(manifest.vendor).length
  } vendor tarball(s) -> ${outDir}\n`
);

