/** 隔离 DSH profile 与 bundle 管理（驱动官方 `dsh plugin --profile <name>`）。 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DSH_PROFILE_TEMPLATE } from './constants';
import { runDshCli, type DshCliOptions, type DshCliResult } from './dshCli';
import { DshCompatError } from './errors';
import type { DshRuntimePaths } from './runtimePaths';

export interface DshProfileManifest {
  name?: string;
  dependencies: Record<string, string>;
  bundles: string[];
}

export interface DshBundleCommandResult {
  result: DshCliResult;
  manifest: DshProfileManifest;
}

type RawProfile = Record<string, unknown> & {
  dependencies?: unknown;
  dsh?: { profile?: { bundles?: unknown } } & Record<string, unknown>;
};

function profilePackagePath(paths: DshRuntimePaths): string {
  return join(paths.profileDir, 'package.json');
}

function readRawProfile(paths: DshRuntimePaths): RawProfile {
  const file = profilePackagePath(paths);
  if (!existsSync(file)) {
    throw new DshCompatError(
      'PROFILE_INVALID',
      `DSH profile 未初始化：${paths.profileName}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new DshCompatError(
      'PROFILE_INVALID',
      `DSH profile package.json 无法解析：${paths.profileName}`,
      { cause: error }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DshCompatError(
      'PROFILE_INVALID',
      `DSH profile package.json 结构非法：${paths.profileName}`
    );
  }
  return parsed as RawProfile;
}

function writeRawProfile(paths: DshRuntimePaths, raw: RawProfile): void {
  mkdirSync(paths.profileDir, { recursive: true });
  writeFileSync(
    profilePackagePath(paths),
    `${JSON.stringify(raw, null, 2)}\n`,
    'utf8'
  );
}

function normalizeManifest(raw: RawProfile): DshProfileManifest {
  const dependencies: Record<string, string> = {};
  if (raw.dependencies && typeof raw.dependencies === 'object') {
    for (const [key, value] of Object.entries(
      raw.dependencies as Record<string, unknown>
    )) {
      if (typeof value === 'string') dependencies[key] = value;
    }
  }
  const rawBundles = raw.dsh?.profile?.bundles;
  const bundles = Array.isArray(rawBundles)
    ? rawBundles.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    name: typeof raw.name === 'string' ? raw.name : undefined,
    dependencies,
    bundles,
  };
}

function assertSafeArgument(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new DshCompatError('INVALID_ARGUMENT', `${label} 非法：${value}`);
  }
  return trimmed;
}

function failureMessage(action: string, result: DshCliResult): string {
  const detail = (result.stderr || result.stdout).trim().slice(-800);
  return `DSH ${action} 失败（exit=${String(result.exitCode)}）${
    detail ? `：${detail}` : ''
  }`;
}

export function readProfileManifest(
  paths: DshRuntimePaths
): DshProfileManifest {
  return normalizeManifest(readRawProfile(paths));
}

/** 确保隔离 profile 已初始化；缺失时用官方模板初始化（不读写用户 ~/.dsh）。 */
export async function ensureProfile(
  paths: DshRuntimePaths,
  options: DshCliOptions = {}
): Promise<DshProfileManifest> {
  if (existsSync(profilePackagePath(paths))) {
    return readProfileManifest(paths);
  }
  const result = await runDshCli(
    paths,
    [
      '--profile',
      paths.profileName,
      '--from-default-profile',
      DSH_PROFILE_TEMPLATE,
      '--dump-config',
    ],
    options
  );
  if (result.exitCode !== 0) {
    throw new DshCompatError(
      'CLI_FAILED',
      failureMessage('profile 初始化', result)
    );
  }
  return readProfileManifest(paths);
}

/** 切换 bundle 是否被选中（写入 profile `dsh.profile.bundles`，不卸载依赖）。 */
export function setBundleSelected(
  paths: DshRuntimePaths,
  bundleName: string,
  enabled: boolean
): DshProfileManifest {
  const name = assertSafeArgument(bundleName, 'bundleName');
  const raw = readRawProfile(paths);
  const manifest = normalizeManifest(raw);
  const bundles = enabled
    ? manifest.bundles.includes(name)
      ? manifest.bundles
      : [...manifest.bundles, name]
    : manifest.bundles.filter((item) => item !== name);
  const nextRaw: RawProfile = {
    ...raw,
    dsh: {
      ...(raw.dsh ?? {}),
      profile: {
        ...(raw.dsh?.profile ?? {}),
        bundles,
      },
    },
  };
  writeRawProfile(paths, nextRaw);
  return normalizeManifest(nextRaw);
}

/** 安装 bundle（tarball / registry specifier）；固定带 `-w` 以适配 profile workspace。 */
export async function addBundle(
  paths: DshRuntimePaths,
  specifier: string,
  options: DshCliOptions = {}
): Promise<DshBundleCommandResult> {
  const spec = assertSafeArgument(specifier, 'specifier');
  await ensureProfile(paths, options);
  const result = await runDshCli(
    paths,
    ['plugin', '--profile', paths.profileName, 'add', '-w', spec],
    options
  );
  if (result.exitCode !== 0) {
    throw new DshCompatError(
      'CLI_FAILED',
      failureMessage('bundle 安装', result)
    );
  }
  return { result, manifest: readProfileManifest(paths) };
}

/** 卸载 bundle；官方命令会同步清理依赖与 `dsh.profile.bundles`。 */
export async function removeBundle(
  paths: DshRuntimePaths,
  packageName: string,
  options: DshCliOptions = {}
): Promise<DshBundleCommandResult> {
  const name = assertSafeArgument(packageName, 'packageName');
  const result = await runDshCli(
    paths,
    ['plugin', '--profile', paths.profileName, 'remove', '-w', name],
    options
  );
  if (result.exitCode !== 0) {
    throw new DshCompatError(
      'CLI_FAILED',
      failureMessage('bundle 卸载', result)
    );
  }
  return { result, manifest: readProfileManifest(paths) };
}
