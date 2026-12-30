#!/usr/bin/env bun
/**
 * T0 基线报告：办公/媒体领域包的文件数、TS 行数、npm 依赖与默认变体 bundle 命中情况。
 *
 * 用法（app 目录）：
 *   bun run scripts/measure-domain-pack-size.ts
 *   bun run scripts/measure-domain-pack-size.ts --out ../.trae/architecture/office-media-pack-baseline.json
 *   bun run scripts/measure-domain-pack-size.ts --no-bundle   # 仅静态统计（快速）
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const APP_DIR = resolve(import.meta.dir, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

const DOMAIN_PACKAGES = ['office', 'tool-office', 'tool-media'] as const;
const BUNDLE_MARKERS = [
  'packages/office/',
  'packages/office-doc/',
  'packages/office-mail/',
  'packages/office-calendar/',
  'packages/tool-office/',
  'packages/tool-media/',
] as const;

function parseArgs(): {
  out?: string;
  includeBundle: boolean;
  features: string[];
} {
  const args = process.argv.slice(2);
  let out: string | undefined;
  let includeBundle = true;
  const features: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--no-bundle') includeBundle = false;
    else if (arg === '--out') out = args[++i];
    else if (arg.startsWith('--out=')) out = arg.slice('--out='.length);
    else if (arg === '--features') {
      features.push(...(args[++i] ?? '').split(',').filter(Boolean));
    } else if (arg.startsWith('--features=')) {
      features.push(
        ...arg
          .slice('--features='.length)
          .split(',')
          .filter(Boolean)
      );
    }
  }
  return { out, includeBundle, features };
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function countLines(files: readonly string[]): number {
  let total = 0;
  for (const file of files) {
    total += readFileSync(file, 'utf8').split(/\r?\n/u).length;
  }
  return total;
}

function packageStats(name: string) {
  const pkgDir = join(REPO_ROOT, 'packages', name);
  const srcDir = join(pkgDir, 'src');
  const allFiles = walkFiles(pkgDir);
  const srcFiles = walkFiles(srcDir);
  const tsFiles = srcFiles.filter((f) => /\.(?:ts|tsx)$/u.test(f));
  const pkgJsonPath = join(pkgDir, 'package.json');
  const pkg = existsSync(pkgJsonPath)
    ? (JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      })
    : {};
  return {
    name: `@openliri/${name}`,
    files: allFiles.length,
    srcFiles: srcFiles.length,
    tsFiles: tsFiles.length,
    tsLines: countLines(tsFiles),
    bytes: allFiles.reduce((sum, f) => sum + statSync(f).size, 0),
    dependencies: pkg.dependencies ?? {},
    optionalDependencies: pkg.optionalDependencies ?? {},
  };
}

interface BunBuildResult {
  success: boolean;
  metafile?: unknown;
  logs?: unknown[];
}
type BunBuildFn = (options: {
  entrypoints: string[];
  target: 'bun';
  external: string[];
  metafile: true;
  write: false;
  features?: string[];
}) => Promise<BunBuildResult>;

async function measureBundle(features: string[]): Promise<{
  entry: string;
  features: string[];
  built: boolean;
  included: Record<string, boolean>;
  inputCount: number;
  error?: string;
}> {
  const build = (Bun as unknown as { build?: BunBuildFn }).build;
  const entry = 'src/pyapp.ts';
  if (!build) {
    return { entry, features, built: false, included: {}, inputCount: 0, error: 'Bun.build unavailable' };
  }
  const cwd = process.cwd();
  try {
    process.chdir(APP_DIR);
    const result = await build({
      entrypoints: [entry],
      target: 'bun',
      external: ['sharp', 'pdfjs-dist', 'yoga-layout'],
      metafile: true,
      write: false,
      ...(features.length > 0 ? { features } : {}),
    });
    if (!result.success || !result.metafile) {
      return {
        entry,
        features,
        built: false,
        included: {},
        inputCount: 0,
        error: (result.logs ?? []).map((l) => String(l)).join('\n').slice(0, 1000),
      };
    }
    const raw =
      typeof result.metafile === 'string'
        ? (JSON.parse(result.metafile) as { inputs?: Record<string, unknown> })
        : (result.metafile as { inputs?: Record<string, unknown> });
    const inputs = Object.keys(raw.inputs ?? {});
    const included: Record<string, boolean> = {};
    for (const marker of BUNDLE_MARKERS) {
      included[marker] = inputs.some((input) =>
        input.replace(/\\/gu, '/').includes(marker)
      );
    }
    return {
      entry,
      features,
      built: true,
      included,
      inputCount: inputs.length,
    };
  } catch (error) {
    return {
      entry,
      features,
      built: false,
      included: {},
      inputCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    process.chdir(cwd);
  }
}

const { out, includeBundle, features } = parseArgs();
const packages = DOMAIN_PACKAGES.map((name) => packageStats(name));
const appPkg = JSON.parse(
  readFileSync(join(APP_DIR, 'package.json'), 'utf8')
) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const report = {
  version: 1,
  generatedAt: new Date().toISOString(),
  packages,
  appDependencies: {
    dependencyCount: Object.keys(appPkg.dependencies ?? {}).length,
    devDependencyCount: Object.keys(appPkg.devDependencies ?? {}).length,
    officeMediaRelated: Object.keys(appPkg.dependencies ?? {}).filter((name) =>
      /office|media|mammoth|xlsx|imapflow|nodemailer|ical/iu.test(name)
    ),
  },
  bundle: includeBundle
    ? await measureBundle(features)
    : {
        entry: 'src/pyapp.ts',
        features,
        built: false,
        included: {},
        inputCount: 0,
        skipped: true,
      },
};

const json = `${JSON.stringify(report, null, 2)}\n`;
if (out) {
  const target = resolve(process.cwd(), out);
  writeFileSync(target, json, 'utf8');
  console.error(`基线已写入: ${relative(REPO_ROOT, target)}`);
}
process.stdout.write(json);
