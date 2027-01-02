/**
 * Python PTC 运行时解析（Phase 3，opt-in）。
 *
 * - `LIRI_PYTHON_RUNTIME` 显式覆盖（指向不存在 ⇒ fail-closed）；
 * - 否则按平台候选探测（Windows: python / py；其它: python3 / python）；
 * - 顺带探测 stdlib 读路径（仅供 Linux Landlock 放行只读目录；其它平台忽略）。
 */

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const execFileAsync = promisify(execFile);

export interface PythonProbeResult {
  available: boolean;
  readPaths?: string[];
}

export interface ResolvePythonRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probe?: (candidate: string) => Promise<PythonProbeResult>;
  /** 将裸命令解析为绝对可执行路径（缺省按 PATH/PATHEXT 查找；失败返回原候选） */
  resolveExecutable?: (candidate: string) => string | null;
}

function isFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    // @ignore-catch — 不可访问按不存在处理（探测语义）
    return false;
  }
}

/**
 * 按 PATH 解析可执行文件绝对路径。
 *
 * 目的：Linux Landlock 策略用 `dirname(runtimePath)` 放行解释器目录；若 runtimePath
 * 是裸命令（`python3`），`dirname` 会退化成 `.`（宿主 cwd ⇒ 误放行项目根只读/执行）。
 * 解析失败保留原候选（由 runner 的 fail-closed/探测兜底）。
 */
function resolveExecutableOnPath(
  candidate: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string | null {
  if (
    candidate.includes('/') ||
    candidate.includes('\\') ||
    isAbsolute(candidate)
  ) {
    const abs = resolve(candidate);
    return isFile(abs) ? abs : null;
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  if (!pathVar) return null;
  const dirs = pathVar
    .split(platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter((d) => d.length > 0);
  const pathext = env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM';
  const rawExts =
    platform === 'win32'
      ? pathext.split(';').filter((e) => e.length > 0)
      : [''];
  const lower = candidate.toLowerCase();
  const exts =
    platform === 'win32' && rawExts.some((e) => lower.endsWith(e.toLowerCase()))
      ? ['']
      : rawExts;
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, candidate + ext);
      if (isFile(full)) return full;
    }
  }
  return null;
}

export interface PythonRuntimeResolution {
  available: boolean;
  path?: string;
  source?: 'override' | 'path';
  reason?: string;
  readPaths?: string[];
}

async function defaultProbe(candidate: string): Promise<PythonProbeResult> {
  try {
    await execFileAsync(candidate, ['--version'], { timeout: 3000 });
  } catch {
    // @ignore-catch — 候选不可用按 unavailable 返回（探测语义）
    return { available: false };
  }
  try {
    const { stdout } = await execFileAsync(
      candidate,
      [
        '-c',
        'import sys; print("\\n".join(p for p in [sys.prefix, sys.base_prefix, sys.exec_prefix, *sys.path] if p))',
      ],
      { timeout: 3000 }
    );
    const readPaths = stdout
      .split(/\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    return { available: true, readPaths: [...new Set(readPaths)] };
  } catch {
    // @ignore-catch — 读路径探测失败不阻断运行（仅 Linux 只读放行会少几项）
    return { available: true };
  }
}

export async function resolvePythonRuntime(
  options: ResolvePythonRuntimeOptions = {}
): Promise<PythonRuntimeResolution> {
  const env = options.env ?? readUtilEnvSnapshot();
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultProbe;
  const resolveExecutable =
    options.resolveExecutable ??
    ((candidate: string) => resolveExecutableOnPath(candidate, env, platform));

  const override = env.LIRI_PYTHON_RUNTIME?.trim();
  if (override) {
    const res = await probe(override);
    if (res.available) {
      return {
        available: true,
        path: resolveExecutable(override) ?? override,
        source: 'override',
        ...(res.readPaths ? { readPaths: res.readPaths } : {}),
      };
    }
    return {
      available: false,
      reason: `LIRI_PYTHON_RUNTIME 指向的 Python 不可用：${override}`,
    };
  }

  const candidates =
    platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const candidate of candidates) {
    const res = await probe(candidate);
    if (res.available) {
      return {
        available: true,
        path: resolveExecutable(candidate) ?? candidate,
        source: 'path',
        ...(res.readPaths ? { readPaths: res.readPaths } : {}),
      };
    }
  }
  return {
    available: false,
    reason:
      `未找到可用的 Python 运行时（已尝试 ${candidates.join(', ')}）。` +
      '请安装 Python 3 或设置 LIRI_PYTHON_RUNTIME。',
  };
}
