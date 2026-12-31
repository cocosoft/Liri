/** 解析 Liri 额外 DSH `--patch` 覆盖层路径列表（`LIRI_DSH_COMPAT_EXTRA_PATCHES`）。 */

import { existsSync } from 'node:fs';
import { delimiter } from 'node:path';

import { DshCompatError } from './errors';

export interface ResolveExtraPatchPathsOptions {
  delimiter?: string;
  exists?: (path: string) => boolean;
}

export function resolveExtraPatchPaths(
  raw: string | undefined,
  options: ResolveExtraPatchPathsOptions = {}
): string[] {
  const separator = options.delimiter ?? delimiter;
  const exists = options.exists ?? existsSync;
  const paths: string[] = [];
  for (const part of (raw ?? '').split(separator)) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (!exists(candidate)) {
      throw new DshCompatError(
        'INVALID_ARGUMENT',
        `额外 DSH 补丁文件不存在：${candidate}`
      );
    }
    if (!paths.includes(candidate)) paths.push(candidate);
  }
  return paths;
}
