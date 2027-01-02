/** DSH CLI 调用封装：统一 DSH_HOME/PATH 环境与 Node 可执行入口。 */

import { delimiter, dirname } from 'node:path';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

import {
  defaultProcessRunner,
  type ProcessRunResult,
  type ProcessRunner,
} from './processRunner';
import type { DshRuntimePaths } from './runtimePaths';

export type DshCliResult = ProcessRunResult;

export interface DshCliOptions {
  runner?: ProcessRunner;
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
}

/** 构造隔离运行环境：DSH_HOME 指向 Liri 托管目录，PATH 前置托管 Node 目录。 */
export function createDshEnv(
  paths: DshRuntimePaths,
  baseEnv: Record<string, string | undefined> = readUtilEnvSnapshot()
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  const basePath = baseEnv.PATH ?? baseEnv.Path ?? '';
  const nodeDir = dirname(paths.nodeBin);
  env.DSH_HOME = paths.dshHome;
  env.PATH = basePath ? `${nodeDir}${delimiter}${basePath}` : nodeDir;
  delete env.Path;
  return env;
}

export async function runDshCli(
  paths: DshRuntimePaths,
  args: string[],
  options: DshCliOptions = {}
): Promise<DshCliResult> {
  const runner = options.runner ?? defaultProcessRunner;
  return runner({
    command: paths.nodeBin,
    args: [paths.dshBin, ...args],
    env: createDshEnv(paths, options.env ?? readUtilEnvSnapshot()),
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 120000,
  });
}
