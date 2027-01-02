/**
 * 运行/磁盘构建身份解析（#2661）。
 *
 * 用于区分「当前进程运行的代码」与「磁盘上的代码/构建产物」：
 * - 运行身份：进程启动时解析一次（`resolveBuildIdentity`）；
 * - 磁盘身份：按需读取 `build-info.json` 或本地 git HEAD（`resolveDiskBuildInfo`）。
 *
 * 解析顺序与既有 `diagnostics.resolveBuildCommit` 保持一致：
 * `LIRI_BUILD_COMMIT`（发布流水线注入）→ `build-info.json`（构建期烘入）→
 * `git rev-parse --short HEAD`（开发机）→ `n/a`。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_VERSION } from '@openliri/infra/constants';
import { resolveProjectRoot } from '@openliri/infra/environment';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export type BuildCommitSource = 'env' | 'stamp' | 'git' | 'none';

export interface BuildIdentity {
  appVersion: string;
  /** 短 commit 或 'n/a' */
  buildCommit: string;
  source: BuildCommitSource;
}

export interface BuildInfoStamp {
  commit?: string;
  commitShort?: string;
  version?: string;
  builtAt?: string;
}

export interface DiskBuildInfo {
  source: 'build-info' | 'git' | 'none';
  buildCommit: string | null;
  builtAt?: string;
}

export interface RuntimeVersionDrift {
  drifted: boolean;
  reasons: Array<'commit_changed' | 'build_rebuilt'>;
  running: {
    appVersion: string;
    buildCommit: string;
    startedAt?: string;
  };
  disk: DiskBuildInfo;
}

function readStamp(projectRoot: string): BuildInfoStamp | null {
  try {
    const file = join(projectRoot, 'build-info.json');
    if (!existsSync(file)) return null;
    const info = JSON.parse(readFileSync(file, 'utf-8')) as BuildInfoStamp;
    if (!info || typeof info !== 'object') return null;
    return info;
  } catch {
    // @ignore-catch —— 构建信息缺失/损坏只意味着"没有身份证"，不应阻断诊断/健康探针
    return null;
  }
}

function shortCommit(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed.slice(0, 12) : null;
}

function gitHead(projectRoot: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      windowsHide: true,
      timeout: 1_500,
    }).trim();
    return out || null;
  } catch {
    // @ignore-catch —— 安装包内没有 git 属正常形态
    return null;
  }
}

/** 解析当前运行进程的构建身份（启动时调用一次即可） */
export function resolveBuildIdentity(
  options: { projectRoot?: string; env?: NodeJS.ProcessEnv } = {}
): BuildIdentity {
  const projectRoot = options.projectRoot ?? resolveProjectRoot();
  const env = options.env ?? readUtilEnvSnapshot();
  const appVersion = (env.APP_VERSION ?? APP_VERSION ?? 'n/a').trim() || 'n/a';

  const injected = env.LIRI_BUILD_COMMIT?.trim();
  if (injected) {
    return { appVersion, buildCommit: shortCommit(injected)!, source: 'env' };
  }
  const stamp = readStamp(projectRoot);
  const stamped = shortCommit(stamp?.commitShort || stamp?.commit);
  if (stamped) {
    return { appVersion, buildCommit: stamped, source: 'stamp' };
  }
  const git = gitHead(projectRoot);
  if (git) {
    return { appVersion, buildCommit: git, source: 'git' };
  }
  return { appVersion, buildCommit: 'n/a', source: 'none' };
}

/** 解析磁盘上当前的构建/源码身份（用于与运行进程对比） */
export function resolveDiskBuildInfo(
  options: { projectRoot?: string } = {}
): DiskBuildInfo {
  const projectRoot = options.projectRoot ?? resolveProjectRoot();
  const stamp = readStamp(projectRoot);
  const stamped = shortCommit(stamp?.commitShort || stamp?.commit);
  if (stamped) {
    return {
      source: 'build-info',
      buildCommit: stamped,
      ...(stamp?.builtAt ? { builtAt: stamp.builtAt } : {}),
    };
  }
  const git = gitHead(projectRoot);
  if (git) {
    return { source: 'git', buildCommit: git };
  }
  return { source: 'none', buildCommit: null };
}

/**
 * 纯判定：运行身份 vs 磁盘身份是否漂移。
 * - commit 不同 ⇒ `commit_changed`（两者的 commit 都可得时才判定）；
 * - commit 相同但构建时间晚于进程启动时间 ⇒ `build_rebuilt`。
 */
export function evaluateRuntimeVersionDrift(input: {
  running: {
    appVersion: string;
    buildCommit: string;
    startedAt?: string;
    startedAtMs?: number;
  };
  disk: DiskBuildInfo;
  diskBuiltAt?: string;
}): RuntimeVersionDrift {
  const reasons: Array<'commit_changed' | 'build_rebuilt'> = [];
  const runningCommit = input.running.buildCommit;
  const diskCommit = input.disk.buildCommit;
  if (
    runningCommit &&
    runningCommit !== 'n/a' &&
    diskCommit &&
    runningCommit !== diskCommit
  ) {
    reasons.push('commit_changed');
  }
  const builtAtMs = input.diskBuiltAt ? Date.parse(input.diskBuiltAt) : NaN;
  const startedAtMs =
    input.running.startedAtMs ??
    (input.running.startedAt ? Date.parse(input.running.startedAt) : NaN);
  if (
    Number.isFinite(builtAtMs) &&
    Number.isFinite(startedAtMs) &&
    builtAtMs > startedAtMs
  ) {
    reasons.push('build_rebuilt');
  }
  return {
    drifted: reasons.length > 0,
    reasons,
    running: {
      appVersion: input.running.appVersion,
      buildCommit: runningCommit,
      ...(input.running.startedAt
        ? { startedAt: input.running.startedAt }
        : {}),
    },
    disk: input.disk,
  };
}
