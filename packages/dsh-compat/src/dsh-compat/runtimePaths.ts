/** 托管 DSH 运行时目录布局与 profile 名校验。 */

import { join, resolve } from 'node:path';

import {
  DSH_DEFAULT_PROFILE_NAME,
  DSH_PROFILE_NAME_PATTERN,
  DSH_RESERVED_PROFILE_NAMES,
} from './constants';
import { DshCompatError } from './errors';

export interface DshRuntimePaths {
  dataRoot: string;
  runtimeRoot: string;
  nodeDir: string;
  nodeBin: string;
  dshRoot: string;
  dshBin: string;
  dshHome: string;
  profilesRoot: string;
  profileName: string;
  profileDir: string;
}

export function validateProfileName(name: string): string {
  if (
    typeof name !== 'string' ||
    !DSH_PROFILE_NAME_PATTERN.test(name) ||
    DSH_RESERVED_PROFILE_NAMES.includes(name)
  ) {
    throw new DshCompatError(
      'INVALID_PROFILE_NAME',
      `无效或保留的 DSH profile 名：${String(name)}`
    );
  }
  return name;
}

export function resolveDshRuntimePaths(options: {
  dataRoot: string;
  profileName?: string;
}): DshRuntimePaths {
  if (
    typeof options.dataRoot !== 'string' ||
    options.dataRoot.trim().length === 0
  ) {
    throw new DshCompatError('INVALID_DATA_ROOT', 'dataRoot 必须是非空路径');
  }
  const profileName = validateProfileName(
    options.profileName ?? DSH_DEFAULT_PROFILE_NAME
  );
  const dataRoot = resolve(options.dataRoot);
  const runtimeRoot = join(dataRoot, 'dsh-runtime');
  const nodeDir = join(runtimeRoot, 'node');
  const nodeBin =
    process.platform === 'win32'
      ? join(nodeDir, 'node.exe')
      : join(nodeDir, 'bin', 'node');
  const dshRoot = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh');
  const dshBin = join(dshRoot, 'lib', 'bin.js');
  const dshHome = join(dataRoot, 'dsh-home');
  const profilesRoot = join(dshHome, 'profiles');
  const profileDir = join(profilesRoot, profileName);
  return {
    dataRoot,
    runtimeRoot,
    nodeDir,
    nodeBin,
    dshRoot,
    dshBin,
    dshHome,
    profilesRoot,
    profileName,
    profileDir,
  };
}
