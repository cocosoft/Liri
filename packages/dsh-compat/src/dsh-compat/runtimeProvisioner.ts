/**
 * 托管 DSH 运行时预置：经 npm 安装平台对应的 Node 二进制包与固定版本
 * `@deepseek-ai/dsh` 到 Liri 数据目录下的隔离 runtime 布局，再以
 * `inspectRuntime` fail-closed 校验。默认不自动触发（需显式 autoProvision）。
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { DSH_COMPAT_DSH_VERSION, DSH_COMPAT_NODE_VERSION } from './constants';
import { DshCompatError } from './errors';
import { defaultProcessRunner, type ProcessRunner } from './processRunner';
import { inspectRuntime, type RuntimeInspection } from './runtimeInspector';
import type { DshRuntimePaths } from './runtimePaths';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export interface ProvisionRuntimeOptions {
  runner?: ProcessRunner;
  env?: Record<string, string | undefined>;
  npmCommand?: string;
  dshVersion?: string;
  nodeVersion?: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  arch?: string;
  onLog?: (line: string) => void;
}

export interface ProvisionRuntimeResult {
  provisioned: boolean;
  inspection: RuntimeInspection;
}

export function nodePackageForPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const key = `${platform}/${arch}`;
  const table: Record<string, string> = {
    'win32/x64': 'node-win-x64',
    'win32/arm64': 'node-win-arm64',
    'linux/x64': 'node-linux-x64',
    'linux/arm64': 'node-linux-arm64',
    'darwin/x64': 'node-darwin-x64',
    'darwin/arm64': 'node-darwin-arm64',
  };
  const packageName = table[key];
  if (!packageName) {
    throw new DshCompatError(
      'PROVISION_FAILED',
      `不支持的平台，无法自动预置托管 Node：${key}`
    );
  }
  return packageName;
}

function nodeBinaryCandidate(
  packageDir: string,
  platform: NodeJS.Platform
): string {
  return platform === 'win32'
    ? join(packageDir, 'bin', 'node.exe')
    : join(packageDir, 'bin', 'node');
}

export async function provisionRuntime(
  paths: DshRuntimePaths,
  options: ProvisionRuntimeOptions = {}
): Promise<ProvisionRuntimeResult> {
  const runner = options.runner ?? defaultProcessRunner;
  const env = options.env ?? readUtilEnvSnapshot();
  const dshVersion = options.dshVersion ?? DSH_COMPAT_DSH_VERSION;
  const nodeVersion = options.nodeVersion ?? DSH_COMPAT_NODE_VERSION;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const timeoutMs = options.timeoutMs ?? 600000;
  const npmCommand =
    options.npmCommand ?? env['LIRI_DSH_NPM_COMMAND']?.trim() ?? 'npm';

  const pre = await inspectRuntime(paths, {
    runner,
    env,
    expectedDshVersion: dshVersion,
  });
  if (pre.ok) {
    return { provisioned: false, inspection: pre };
  }

  const nodePackage = nodePackageForPlatform(platform, arch);
  const staging = join(paths.runtimeRoot, '.provision', 'node');
  mkdirSync(staging, { recursive: true });
  writeFileSync(
    join(staging, 'package.json'),
    `${JSON.stringify({ name: 'liri-dsh-node-provision', private: true }, null, 2)}\n`,
    'utf8'
  );

  const runNpm = async (
    npmArgs: string[],
    cwd: string,
    label: string
  ): Promise<void> => {
    options.onLog?.(`${label}: ${npmCommand} ${npmArgs.join(' ')}`);
    const result = await runner({
      command: npmCommand,
      args: [
        'install',
        ...npmArgs,
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
      ],
      env,
      cwd,
      timeoutMs,
    });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(-800);
      throw new DshCompatError(
        'PROVISION_FAILED',
        `${label} 失败（exit=${String(result.exitCode)}）${
          detail ? `：${detail}` : ''
        }`
      );
    }
  };

  try {
    await runNpm([`${nodePackage}@${nodeVersion}`], staging, '安装托管 Node');
    const packageDir = join(staging, 'node_modules', nodePackage);
    const candidate = nodeBinaryCandidate(packageDir, platform);
    if (!existsSync(candidate)) {
      throw new DshCompatError(
        'PROVISION_FAILED',
        `托管 Node 二进制未找到：${candidate}`
      );
    }
    mkdirSync(dirname(paths.nodeBin), { recursive: true });
    copyFileSync(candidate, paths.nodeBin);
    if (platform !== 'win32') chmodSync(paths.nodeBin, 0o755);
  } finally {
    rmSync(join(paths.runtimeRoot, '.provision'), {
      recursive: true,
      force: true,
    });
  }

  mkdirSync(paths.runtimeRoot, { recursive: true });
  const runtimeManifest = join(paths.runtimeRoot, 'package.json');
  if (!existsSync(runtimeManifest)) {
    writeFileSync(
      runtimeManifest,
      `${JSON.stringify(
        { name: 'liri-dsh-runtime', private: true, type: 'module' },
        null,
        2
      )}\n`,
      'utf8'
    );
  }
  await runNpm(
    [`@deepseek-ai/dsh@${dshVersion}`],
    paths.runtimeRoot,
    '安装 DSH 运行时'
  );

  const post = await inspectRuntime(paths, {
    runner,
    env,
    expectedDshVersion: dshVersion,
  });
  if (!post.ok) {
    throw new DshCompatError(
      'PROVISION_FAILED',
      `运行时预置后校验失败：${post.issues.join('; ')}`
    );
  }
  return { provisioned: true, inspection: post };
}

export interface EnsureProvisionedRuntimeOptions extends ProvisionRuntimeOptions {
  /** true 时在运行时缺失/不匹配时自动执行 npm 预置；默认 false（fail-closed）。 */
  autoProvision?: boolean;
}

export async function ensureProvisionedRuntime(
  paths: DshRuntimePaths,
  options: EnsureProvisionedRuntimeOptions = {}
): Promise<ProvisionRuntimeResult> {
  const inspection = await inspectRuntime(paths, {
    runner: options.runner,
    env: options.env,
    ...(options.dshVersion ? { expectedDshVersion: options.dshVersion } : {}),
  });
  if (inspection.ok) {
    return { provisioned: false, inspection };
  }
  if (!options.autoProvision) {
    throw new DshCompatError(
      'RUNTIME_MISSING',
      `托管 DSH 运行时不可用：${inspection.issues.join('; ')}。可设置 LIRI_DSH_COMPAT_AUTO_PROVISION=true 自动预置，或参考 packages/dsh-compat/README.md 手动准备。`
    );
  }
  return provisionRuntime(paths, options);
}
